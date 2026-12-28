const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3000;

app.use(express.static(path.join(__dirname, "public")));

const rooms = new Map();
const COLORS = ["#38bdf8", "#f472b6", "#a78bfa", "#34d399", "#fb923c", "#facc15", "#f87171"];
const MAX_PLAYERS = 7;
const MIN_PLAYERS = 3;
const DISCUSSION_SECONDS = 180;

function makeCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code;
  do {
    code = Array.from({length: 5}, () => chars[crypto.randomInt(chars.length)]).join("");
  } while (rooms.has(code));
  return code;
}
function cleanText(value, max) {
  return String(value || "").trim().slice(0, max);
}
function publicPlayers(room) {
  return [...room.players.values()].map(p => ({
    id: p.id, name: p.name, color: p.color, ready: !!(p.stories && p.stories.length === 2),
    score: p.score
  }));
}
function emitLobby(room) {
  io.to(room.code).emit("lobby:update", {
    code: room.code, hostId: room.hostId, players: publicPlayers(room),
    phase: room.phase
  });
}
function sendPrivateRoles(room) {
  for (const p of room.players.values()) {
    const isImpostor = p.id === room.impostorId;
    io.to(p.id).emit("game:role", {
      round: room.round, maxRounds: room.maxRounds, name: p.name,
      isImpostor,
      message: isImpostor
        ? "أنت الإمبوستر! هذه القصة هي الملف المطروح للتحقيق. حاول إبعاد الشك عنك."
        : "أنت لاعب آمن. ناقش مع الآخرين وحاول كشف الإمبوستر."
    });
  }
}
function startDiscussion(room) {
  room.phase = "discussion";
  room.deadline = Date.now() + DISCUSSION_SECONDS * 1000;
  io.to(room.code).emit("game:discussion", {
    round: room.round, maxRounds: room.maxRounds,
    story: room.currentStory, seconds: DISCUSSION_SECONDS,
    deadline: room.deadline
  });
  clearInterval(room.timer);
  room.timer = setInterval(() => {
    const remaining = Math.max(0, Math.ceil((room.deadline - Date.now()) / 1000));
    io.to(room.code).emit("game:timer", {remaining});
    if (remaining <= 0) {
      clearInterval(room.timer);
      room.timer = null;
      startVoting(room);
    }
  }, 1000);
}
function startVoting(room) {
  if (room.phase !== "discussion") return;
  clearInterval(room.timer);
  room.timer = null;
  room.phase = "voting";
  room.votes = {};
  io.to(room.code).emit("game:voting", {
    round: room.round,
    players: publicPlayers(room).map(({id,name,color}) => ({id,name,color}))
  });
}
function finishRound(room) {
  room.phase = "results";
  const impostor = room.players.get(room.impostorId);
  let caught = false;
  for (const [voterId, targetId] of Object.entries(room.votes)) {
    if (voterId !== room.impostorId && targetId === room.impostorId) {
      const voter = room.players.get(voterId);
      if (voter) voter.score += 1;
      caught = true;
    }
  }
  if (!caught && impostor) impostor.score += 2;
  const ranking = [...room.players.values()]
    .sort((a,b) => b.score - a.score)
    .map((p,i) => ({id:p.id, name:p.name, color:p.color, score:p.score, rank:i+1}));
  io.to(room.code).emit("game:results", {
    round: room.round, maxRounds: room.maxRounds, caught,
    impostor: impostor ? {id: impostor.id, name: impostor.name, color: impostor.color} : null,
    ranking, votes: Object.keys(room.votes).length
  });
}
function nextRound(room) {
  room.round += 1;
  beginRound(room);
}
function beginRound(room) {
  if (room.round > room.maxRounds) {
    room.phase = "finished";
    const ranking = [...room.players.values()].sort((a,b)=>b.score-a.score)
      .map((p,i)=>({id:p.id,name:p.name,color:p.color,score:p.score,rank:i+1}));
    io.to(room.code).emit("game:finished", {ranking});
    return;
  }
  room.impostorId = room.impostorSchedule[room.round - 1];
  const impostor = room.players.get(room.impostorId);
  if (!impostor) return;
  const story = impostor.stories[crypto.randomInt(impostor.stories.length)];
  room.currentStory = story;
  room.phase = "roles";
  room.votes = {};
  for (const p of room.players.values()) {
    io.to(p.id).emit("game:role", {
      round: room.round, maxRounds: room.maxRounds, name: p.name,
      isImpostor: p.id === room.impostorId,
      message: p.id === room.impostorId
        ? "أنت الإمبوستر! هذه القصة هي الملف المطروح للتحقيق. حاول إبعاد الشك عنك."
        : "أنت لاعب آمن. ناقش مع الآخرين وحاول كشف الإمبوستر."
    });
  }
  io.to(room.code).emit("game:roles-ready", {round:room.round,maxRounds:room.maxRounds});
  // The story is broadcast only after private role messages have been sent.
  setTimeout(() => {
    if (rooms.get(room.code) !== room || room.phase !== "roles") return;
    startDiscussion(room);
  }, 5000);
}
function buildSchedule(playerIds, rounds) {
  for (let attempt=0; attempt<500; attempt++) {
    const first = [...playerIds].sort(()=>Math.random()-0.5);
    const extra = [...playerIds].sort(()=>Math.random()-0.5).slice(0, rounds-playerIds.length);
    const candidate = [...first, ...extra];
    if (candidate.every((id,i)=>i===0 || id !== candidate[i-1])) return candidate;
  }
  const out = [];
  while (out.length < rounds) {
    const choices = playerIds.filter(id => id !== out[out.length-1]);
    out.push(choices[crypto.randomInt(choices.length)]);
  }
  return out;
}

io.on("connection", socket => {
  socket.on("room:create", ({name} = {}, cb = () => {}) => {
    name = cleanText(name, 20);
    if (!name) return cb({ok:false,error:"اكتب اسمك أولاً."});
    const code = makeCode();
    const room = {
      code, hostId: socket.id, players: new Map(), phase:"lobby",
      round:0, maxRounds:0, votes:{}, timer:null
    };
    room.players.set(socket.id, {
      id:socket.id, name, color:COLORS[0], stories:null, score:0
    });
    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;
    cb({ok:true,code,playerId:socket.id});
    emitLobby(room);
  });

  socket.on("room:join", ({code,name} = {}, cb = () => {}) => {
    code = cleanText(code, 5).toUpperCase();
    name = cleanText(name, 20);
    const room = rooms.get(code);
    if (!room) return cb({ok:false,error:"الغرفة غير موجودة. تأكد من الكود."});
    if (room.phase !== "lobby") return cb({ok:false,error:"اللعبة بدأت بالفعل، لا يمكن الانضمام الآن."});
    if (!name) return cb({ok:false,error:"اكتب اسمك أولاً."});
    if (room.players.size >= MAX_PLAYERS) return cb({ok:false,error:"الغرفة مكتملة (7 لاعبين كحد أقصى)."});
    if ([...room.players.values()].some(p=>p.name.toLowerCase()===name.toLowerCase()))
      return cb({ok:false,error:"هذا الاسم مستخدم في الغرفة."});
    const color = COLORS[room.players.size];
    room.players.set(socket.id,{id:socket.id,name,color,stories:null,score:0});
    socket.join(code);
    socket.data.roomCode = code;
    cb({ok:true,code,playerId:socket.id});
    emitLobby(room);
  });

  socket.on("player:stories", ({story1,story2} = {}, cb = () => {}) => {
    const room = rooms.get(socket.data.roomCode);
    const p = room && room.players.get(socket.id);
    if (!room || !p || room.phase !== "lobby") return cb({ok:false,error:"لا يمكن تعديل القصص الآن."});
    story1 = cleanText(story1, 700);
    story2 = cleanText(story2, 700);
    if (!story1 || !story2) return cb({ok:false,error:"اكتب القصتين قبل الحفظ."});
    p.stories = [story1,story2];
    cb({ok:true});
    emitLobby(room);
  });

  socket.on("game:start", (_, cb = () => {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id) return cb({ok:false,error:"المضيف فقط يستطيع بدء اللعبة."});
    if (room.phase !== "lobby") return cb({ok:false,error:"اللعبة بدأت بالفعل."});
    if (room.players.size < MIN_PLAYERS) return cb({ok:false,error:"تحتاجون إلى 3 لاعبين على الأقل."});
    const players = [...room.players.values()];
    if (players.some(p=>!p.stories || p.stories.length !== 2))
      return cb({ok:false,error:"يجب أن يحفظ كل لاعب قصتيه أولاً."});
    room.maxRounds = room.players.size + 2;
    room.round = 1;
    room.impostorSchedule = buildSchedule(players.map(p=>p.id),room.maxRounds);
    players.forEach(p=>p.score=0);
    cb({ok:true});
    beginRound(room);
  });

  socket.on("game:vote", ({targetId} = {}, cb = () => {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.phase !== "voting") return cb({ok:false,error:"التصويت غير متاح الآن."});
    if (!room.players.has(socket.id)) return cb({ok:false,error:"أنت لست في هذه الغرفة."});
    if (room.votes[socket.id]) return cb({ok:false,error:"تم تسجيل صوتك بالفعل."});
    if (!room.players.has(targetId)) return cb({ok:false,error:"اللاعب المحدد غير موجود."});
    room.votes[socket.id] = targetId;
    cb({ok:true});
    io.to(room.code).emit("game:vote-count",{count:Object.keys(room.votes).length,total:room.players.size});
    if (Object.keys(room.votes).length === room.players.size) finishRound(room);
  });

  socket.on("game:early-vote", (_, cb = () => {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id) return cb({ok:false,error:"المضيف فقط يستطيع إنهاء النقاش مبكراً."});
    if (room.phase !== "discussion") return cb({ok:false,error:"مرحلة النقاش غير نشطة."});
    cb({ok:true});
    startVoting(room);
  });

  socket.on("game:next", (_, cb = () => {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id) return cb({ok:false,error:"المضيف فقط يستطيع الانتقال للجولة التالية."});
    if (room.phase !== "results") return cb({ok:false,error:"انتظروا ظهور النتائج."});
    cb({ok:true});
    nextRound(room);
  });

  socket.on("disconnect", () => {
    const code = socket.data.roomCode;
    const room = code && rooms.get(code);
    if (!room) return;
    if (room.phase === "lobby") {
      room.players.delete(socket.id);
      if (room.players.size === 0) rooms.delete(code);
      else {
        if (room.hostId === socket.id) room.hostId = room.players.keys().next().value;
        room.players.forEach((p,i)=>p.color=COLORS[[...room.players.keys()].indexOf(p.id)]);
        emitLobby(room);
      }
    } else {
      // Keep the player record for score and results; a disconnected player cannot vote.
      if (room.phase === "voting" && !room.votes[socket.id]) {
        room.votes[socket.id] = room.impostorId; // no vote is not counted as a successful accusation
        if (Object.keys(room.votes).length === room.players.size) finishRound(room);
      }
      io.to(code).emit("room:notice",{message:"انقطع اتصال أحد اللاعبين. يمكنه إعادة فتح الرابط للانضمام مجدداً إذا بقيت الجلسة متاحة."});
    }
  });
});

server.listen(PORT, () => console.log(`Impostor Online running on port ${PORT}`));
