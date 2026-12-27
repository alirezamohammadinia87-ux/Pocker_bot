const { Telegraf, Markup } = require('telegraf');
const http = require('http');

const BOT_TOKEN = (process.env.BOT_TOKEN || '')
  .trim()
  .replace(/^(['"])(.*)\1$/, '$2')
  .trim();
if (!BOT_TOKEN) {
  console.error('❌ خطا: متغیر محیطی BOT_TOKEN تنظیم نشده است.');
  process.exit(1);
}

const bot = new Telegraf(BOT_TOKEN);

const games = new Map();
const privateUsers = new Set();

const SUITS = ['♠','♥','♦','♣'];
const RANKS = [2,3,4,5,6,7,8,9,10,11,12,13,14];
const RANK_STR = {11:'J',12:'Q',13:'K',14:'A'};
const HAND_NAMES = {
  0:'کارت بالا', 1:'یک جفت', 2:'دو جفت', 3:'سه‌تایی',
  4:'استریت', 5:'فلاش', 6:'فول‌هاوس', 7:'چهارتایی', 8:'استریت فلاش'
};

const RULES_TEXT =
  `📜 <b>قوانین پوکر (Texas Hold'em)</b>\n\n`+
  `• هر بازیکن ۱۰۰۰ سکه دارد و ۲ کارت خصوصی می‌گیرد.\n`+
  `• ۵ کارت روی زمین پخش می‌شود (فلاپ، ترن، ریور).\n`+
  `• بلایند کوچک: ۱۰ — بلایند بزرگ: ۲۰.\n`+
  `• در نوبتت می‌توانی: فولد، چک، کال، رِیز یا ال‌این کنی.\n`+
  `• برای کم/زیاد کردن شرط رِیز از دکمه‌های ➖/➕ استفاده کن و در آخر ✅ تأیید را بزن.\n`+
  `• یا در گروه بنویس: /raise 150\n\n`+
  `🏆 <b>رتبهٔ دست‌ها (از قوی به ضعیف):</b>\n`+
  `1️⃣ استریت فلاش\n`+
  `2️⃣ چهارتایی\n`+
  `3️⃣ فول‌هاوس\n`+
  `4️⃣ فلاش\n`+
  `5️⃣ استریت\n`+
  `6️⃣ سه‌تایی\n`+
  `7️⃣ دو جفت\n`+
  `8️⃣ یک جفت\n`+
  `9️⃣ کارت بالا\n\n`+
  `💡 دستورات گروه: /newgame /join /deal /cards /table /raise /rules /endgame /leave`;

function esc(s){
  return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}
function rankStr(r){ return RANK_STR[r] || String(r); }
function cardStr(c){ return rankStr(c.r) + c.s; }
function handStr(cards){ return cards.map(cardStr).join(' '); }
function shuffle(a){
  for(let i=a.length-1;i>0;i--){
    const j=Math.floor(Math.random()*(i+1));
    [a[i],a[j]]=[a[j],a[i]];
  }
  return a;
}
function createDeck(){
  const d=[];
  for(const s of SUITS) for(const r of RANKS) d.push({r,s});
  return shuffle(d);
}

/* ---------- ارزیابی دست ---------- */
function eval5(cards){
  const ranks = cards.map(c=>c.r).sort((a,b)=>b-a);
  const suits = cards.map(c=>c.s);
  const flush = suits.every(s=>s===suits[0]);
  const uniq = [...new Set(ranks)];
  let straight=false, high=0;
  if(uniq.length===5){
    let ok=true;
    for(let i=0;i<4;i++) if(uniq[i]-uniq[i+1]!==1){ok=false;break;}
    if(ok){straight=true;high=uniq[0];}
    if(uniq[0]===14&&uniq[1]===5&&uniq[2]===4&&uniq[3]===3&&uniq[4]===2){
      straight=true; high=5;
    }
  }
  const cnt={};
  ranks.forEach(r=>cnt[r]=(cnt[r]||0)+1);
  const g=Object.entries(cnt).map(([r,c])=>({r:+r,c})).sort((a,b)=>b.c-a.c||b.r-a.r);
  const c0=g[0]?.c||0, c1=g[1]?.c||0;

  if(flush&&straight) return {cat:8,k:[high]};
  if(c0===4) return {cat:7,k:g.map(x=>x.r)};
  if(c0===3&&c1===2) return {cat:6,k:g.map(x=>x.r)};
  if(flush) return {cat:5,k:ranks};
  if(straight) return {cat:4,k:[high]};
  if(c0===3) return {cat:3,k:g.map(x=>x.r)};
  if(c0===2&&c1===2) return {cat:2,k:g.map(x=>x.r)};
  if(c0===2) return {cat:1,k:g.map(x=>x.r)};
  return {cat:0,k:ranks};
}
function cmpHands(a,b){
  if(a.cat!==b.cat) return a.cat-b.cat;
  for(let i=0;i<Math.max(a.k.length,b.k.length);i++){
    const x=a.k[i]||0, y=b.k[i]||0;
    if(x!==y) return x-y;
  }
  return 0;
}
function combos(arr,k){
  const res=[];
  (function h(s,ch){
    if(ch.length===k){res.push([...ch]);return;}
    for(let i=s;i<arr.length;i++){ch.push(arr[i]);h(i+1,ch);ch.pop();}
  })(0,[]);
  return res;
}
function eval7(cards){
  let best=null;
  for(const c of combos(cards,5)){
    const h=eval5(c);
    if(!best||cmpHands(h,best)>0) best=h;
  }
  return best;
}

/* ---------- مدل بازی ---------- */
function newGame(chatId, hostId){
  return {
    chatId, hostId, players: [], phase:'waiting',
    deck:[], communityCards:[],
    pot:0, currentBet:0, minRaise:20,
    smallBlind:10, bigBlind:20,
    dealerIndex:-1, currentPlayerIndex:-1,
    handNumber:0, mainMessageId:null,
  };
}

function phaseFarsi(p){
  return {
    waiting:'در انتظار بازیکنان', preflop:'پیش‌فلاپ', flop:'فلاپ',
    turn:'ترن', river:'ریور', showdown:'نمایش', ended:'پایان'
  }[p]||p;
}

function tableText(game){
  const L=[];
  L.push(`🃏 <b>پوکر — دست #${game.handNumber}</b>`);
  L.push(`فاز: <b>${phaseFarsi(game.phase)}</b>\n`);

  game.players.forEach((p,i)=>{
    const b=[];
    if(i===game.dealerIndex) b.push('🎲');
    if(i===game.currentPlayerIndex && game.phase!=='showdown' && game.phase!=='ended') b.push('▶️');
    if(p.folded) b.push('❌');
    if(p.allIn) b.push('💥');
    const badges = b.length ? ' '+b.join(' ') : '';
    L.push(`• <b>${esc(p.name)}</b> — ${p.chips}💰${p.bet>0?` (${p.bet})`:''}${badges}`);
  });

  L.push('');
  if(game.pot>0) L.push(`💰 پات: <b>${game.pot}</b>`);
  if(game.currentBet>0) L.push(`🎯 شرط فعلی: <b>${game.currentBet}</b>`);

  const cur = game.players[game.currentPlayerIndex];
  if(cur && ['preflop','flop','turn','river'].includes(game.phase)){
    const minRaiseTotal = Math.max(game.currentBet + game.minRaise, game.bigBlind);
    const maxRaiseTotal = cur.bet + cur.chips;
    const draft = cur.raiseDraft != null
      ? cur.raiseDraft
      : Math.min(maxRaiseTotal, minRaiseTotal);
    L.push(`📈 شرط پیشنهادی رِیز: <b>${draft}</b>`);
  }

  if(game.communityCards.length){
    L.push(`\n🃏 زمین: <b>${handStr(game.communityCards)}</b>`);
  }
  return L.join('\n');
}

/* ---------- کیبورد یکپارچه (همه دکمه‌ها با هم) ---------- */
function actionKeyboard(game){
  const p = game.players[game.currentPlayerIndex];
  if(!p || p.folded || p.allIn || ['waiting','showdown','ended'].includes(game.phase)) return null;

  const toCall = Math.max(0, game.currentBet - p.bet);
  const minRaiseTotal = Math.max(game.currentBet + game.minRaise, game.bigBlind);
  const maxRaiseTotal = p.bet + p.chips;
  const draft = p.raiseDraft != null
    ? p.raiseDraft
    : Math.min(maxRaiseTotal, minRaiseTotal);

  const row1 = [Markup.button.callback('❌ فولد', 'fold')];

  if(toCall > 0){
    const callAmt = Math.min(toCall, p.chips);
    row1.push(Markup.button.callback(`💰 کال ${callAmt}`, 'call'));
  } else {
    row1.push(Markup.button.callback('✓ چک', 'check'));
  }

  if(p.chips > 0){
    row1.push(Markup.button.callback('💥 ال‌این', 'allin'));
  }

  const rows = [row1];

  if(minRaiseTotal <= maxRaiseTotal && p.chips > toCall){
    rows.push([
      Markup.button.callback('➖ ۱۰', 'adj:-10'),
      Markup.button.callback('➖ ۵۰', 'adj:-50'),
      Markup.button.callback('➕ ۵۰', 'adj:50'),
      Markup.button.callback('➕ ۱۰', 'adj:10')
    ]);
    rows.push([
      Markup.button.callback(`✅ تأیید رِیز (${draft})`, 'confirm_raise'),
      Markup.button.callback('🔙 لغو شرط', 'cancel_raise')
    ]);
  }

  rows.push([Markup.button.callback('📜 قوانین', 'show_rules')]);

  return Markup.inlineKeyboard(rows);
}

async function editMain(game, text, kb){
  const opts = { parse_mode:'HTML', ...(kb || {}) };
  try{
    if(game.mainMessageId){
      await bot.telegram.editMessageText(game.chatId, game.mainMessageId, undefined, text, opts);
    } else {
      const m = await bot.telegram.sendMessage(game.chatId, text, opts);
      game.mainMessageId = m.message_id;
    }
  } catch(e){
    if(e.description && e.description.includes('message is not modified')) return;
    try{
      const m = await bot.telegram.sendMessage(game.chatId, text, opts);
      game.mainMessageId = m.message_id;
    } catch(err){
      console.log('editMain err:', err.message);
    }
  }
}

async function updateTableUI(game){
  await editMain(game, tableText(game), actionKeyboard(game));
}

/* ---------- دستورات ---------- */
bot.on('message', (ctx, next) => {
  if(ctx.chat.type==='private') privateUsers.add(ctx.from.id);
  return next();
});

bot.start(ctx => {
  if(ctx.chat.type==='private'){
    ctx.reply(
      `🎰 سلام! به ربات پوکر خوش آمدی.\n\n`+
      `<b>راه‌اندازی:</b>\n`+
      `۱. من را به یک گروه اضافه کن\n`+
      `۲. در گروه /newgame بزن\n`+
      `۳. بقیه /join بزنند\n`+
      `۴. میزبان /deal بزند تا دست شروع شود\n\n`+
      `📜 برای دیدن قوانین کامل /rules بزن.`,
      { parse_mode:'HTML' }
    );
  } else {
    ctx.reply('برای پیوستن /join بزنید. برای شروع، میزبان /deal بزند. برای قوانین /rules بزنید.');
  }
});

bot.command('rules', ctx => {
  ctx.reply(RULES_TEXT, { parse_mode:'HTML' });
});

bot.action('show_rules', async ctx => {
  await ctx.answerCbQuery();
  await ctx.reply(RULES_TEXT, { parse_mode:'HTML' });
});

bot.command('newgame', ctx => {
  if(ctx.chat.type==='private') return ctx.reply('فقط در گروه.');
  const chatId = ctx.chat.id;
  const ex = games.get(chatId);
  if(ex && ex.phase!=='ended' && ex.phase!=='waiting'){
    return ctx.reply('یک بازی فعال وجود دارد. اول /endgame بزنید.');
  }
  games.set(chatId, newGame(chatId, ctx.from.id));
  ctx.reply(
    `🃏 <b>بازی ساخته شد!</b>\n\n`+
    `میزبان: ${esc(ctx.from.first_name)}\n`+
    `بازیکنان دیگر /join بزنند.\n`+
    `میزبان /deal بزند تا شروع شود.`,
    { parse_mode:'HTML' }
  );
});

bot.command('join', async ctx => {
  if(ctx.chat.type==='private') return ctx.reply('فقط در گروه.');
  const game = games.get(ctx.chat.id);
  if(!game) return ctx.reply('بازی وجود ندارد. /newgame بزنید.');
  if(game.phase!=='waiting') return ctx.reply('بازی در جریان است.');
  if(game.players.length>=8) return ctx.reply('ظرفیت پر است (حداکثر ۸).');
  if(game.players.find(p=>p.id===ctx.from.id)) return ctx.reply('شما قبلاً پیوسته‌اید.');

  if(!privateUsers.has(ctx.from.id)){
    try {
      await bot.telegram.sendMessage(ctx.from.id, '🎉 به بازی پوکر پیوستی!');
      privateUsers.add(ctx.from.id);
    } catch(e){
      return ctx.reply(`${esc(ctx.from.first_name)} جان، اول در چت خصوصی به من /start بده تا بتوانم کارت‌ها را بفرستم.`, {parse_mode:'HTML'});
    }
  }

  game.players.push({
    id: ctx.from.id,
    name: ctx.from.first_name + (ctx.from.last_name ? ' ' + ctx.from.last_name : ''),
    chips: 1000, cards: [], bet: 0,
    folded: false, allIn: false, hasActed: false,
    totalContribution: 0, raiseDraft: null,
  });

  ctx.reply(`✅ <b>${esc(ctx.from.first_name)}</b> پیوست! (${game.players.length} نفر)\nمنتظر میزبان...`, {parse_mode:'HTML'});
});

bot.command('deal', ctx => {
  if(ctx.chat.type==='private') return;
  const game = games.get(ctx.chat.id);
  if(!game) return ctx.reply('بازی وجود ندارد.');
  if(ctx.from.id!==game.hostId) return ctx.reply('فقط میزبان.');
  if(!['waiting','showdown','ended'].includes(game.phase)) return ctx.reply('دست در جریان است.');
  if(game.players.length<2) return ctx.reply('حداقل ۲ نفر لازم است.');

  if(game.phase==='ended'){
    for(const p of game.players){ p.chips = 1000; p.raiseDraft = null; }
    game.phase = 'waiting';
    game.dealerIndex = -1;
    game.mainMessageId = null;
  }
  startHand(game);
});

bot.command('cards', async ctx => {
  if(ctx.chat.type==='private') return;
  const game = games.get(ctx.chat.id);
  if(!game) return;
  const p = game.players.find(x=>x.id===ctx.from.id);
  if(!p || !p.cards.length) return ctx.reply('کارتی ندارید.');
  try {
    await bot.telegram.sendMessage(ctx.from.id, `🎴 کارت‌های شما:\n\n<b>${handStr(p.cards)}</b>`, {parse_mode:'HTML'});
    ctx.reply('📬 به صورت خصوصی فرستادم.');
  } catch(e){
    ctx.reply('به من /start بده تا بتوانم کارت‌ها را بفرستم.');
  }
});

bot.command('table', ctx => {
  if(ctx.chat.type==='private') return;
  const game = games.get(ctx.chat.id);
  if(!game) return;
  ctx.reply(tableText(game), {parse_mode:'HTML'});
});

bot.command('raise', async ctx => {
  if(ctx.chat.type==='private') return;
  const game = games.get(ctx.chat.id);
  if(!game || ['waiting','showdown','ended'].includes(game.phase)) return;
  const p = game.players[game.currentPlayerIndex];
  if(!p || p.id !== ctx.from.id) return ctx.reply('نوبت شما نیست.');
  const parts = ctx.message.text.trim().split(/\s+/);
  const amount = parseInt(parts[1]);
  if(!amount || isNaN(amount)) return ctx.reply('مثال: /raise 150');

  const minRaiseTotal = Math.max(game.currentBet + game.minRaise, game.bigBlind);
  const maxRaiseTotal = p.bet + p.chips;
  if(amount < minRaiseTotal) return ctx.reply(`حداقل شرط: ${minRaiseTotal}`);
  if(amount > maxRaiseTotal) return ctx.reply(`حداکثر شرط: ${maxRaiseTotal}`);

  p.raiseDraft = null;
  applyRaise(game, p, amount);
  ctx.reply(`📈 شرط به ${amount} افزایش یافت.`);
  await afterAction(game);
});

bot.command('endgame', ctx => {
  if(ctx.chat.type==='private') return;
  const game = games.get(ctx.chat.id);
  if(!game) return;
  if(ctx.from.id!==game.hostId) return ctx.reply('فقط میزبان.');
  games.delete(ctx.chat.id);
  ctx.reply('🛑 بازی پایان یافت.');
});

bot.command('leave', ctx => {
  if(ctx.chat.type==='private') return;
  const game = games.get(ctx.chat.id);
  if(!game) return;
  if(game.phase!=='waiting') return ctx.reply('فقط قبل از شروع می‌شود.');
  game.players = game.players.filter(p=>p.id!==ctx.from.id);
  ctx.reply('خارج شدی.');
});

/* ---------- دکمه‌های شیشه‌ای ---------- */
bot.action(/^adj:(-?\d+)$/, async ctx => {
  const game = games.get(ctx.chat.id);
  if(!game) return ctx.answerCbQuery();
  const p = game.players[game.currentPlayerIndex];
  if(!p || p.id !== ctx.from.id) return ctx.answerCbQuery('نوبت شما نیست!', {show_alert:true});

  const delta = parseInt(ctx.match[1]);
  const minRaiseTotal = Math.max(game.currentBet + game.minRaise, game.bigBlind);
  const maxRaiseTotal = p.bet + p.chips;
  const cur = p.raiseDraft != null ? p.raiseDraft : Math.min(maxRaiseTotal, minRaiseTotal);
  p.raiseDraft = Math.max(minRaiseTotal, Math.min(maxRaiseTotal, cur + delta));

  await ctx.answerCbQuery();
  updateTableUI(game);
});

bot.action('cancel_raise', async ctx => {
  const game = games.get(ctx.chat.id);
  if(!game) return ctx.answerCbQuery();
  const p = game.players[game.currentPlayerIndex];
  if(!p || p.id !== ctx.from.id) return ctx.answerCbQuery('نوبت شما نیست!', {show_alert:true});
  p.raiseDraft = null;
  await ctx.answerCbQuery('شرط لغو شد');
  updateTableUI(game);
});

bot.action(/^(fold|check|call|allin|confirm_raise)$/, async ctx => {
  const game = games.get(ctx.chat.id);
  if(!game || ['waiting','showdown','ended'].includes(game.phase)){
    return ctx.answerCbQuery();
  }
  if(game.players[game.currentPlayerIndex]?.id !== ctx.from.id){
    return ctx.answerCbQuery('نوبت شما نیست!', {show_alert:true});
  }

  const player = game.players[game.currentPlayerIndex];
  const action = ctx.match[1];
  await ctx.answerCbQuery();

  if(action==='fold'){
    player.folded = true;
    player.hasActed = true;
    player.raiseDraft = null;
  }
  else if(action==='check'){
    if(player.bet !== game.currentBet) return;
    player.hasActed = true;
    player.raiseDraft = null;
  }
  else if(action==='call'){
    const toCall = Math.min(game.currentBet - player.bet, player.chips);
    player.chips -= toCall;
    player.bet += toCall;
    player.totalContribution += toCall;
    game.pot += toCall;
    if(player.chips===0) player.allIn = true;
    player.hasActed = true;
    player.raiseDraft = null;
  }
  else if(action==='confirm_raise'){
    const minRaiseTotal = Math.max(game.currentBet + game.minRaise, game.bigBlind);
    const maxRaiseTotal = player.bet + player.chips;
    const amount = player.raiseDraft != null
      ? player.raiseDraft
      : Math.min(maxRaiseTotal, minRaiseTotal);
    player.raiseDraft = null;
    if(amount < minRaiseTotal || amount > maxRaiseTotal) return;
    applyRaise(game, player, amount);
  }
  else if(action==='allin'){
    player.raiseDraft = null;
    const allIn = player.chips;
    const newBet = player.bet + allIn;
    player.chips = 0;
    player.bet = newBet;
    player.totalContribution += allIn;
    game.pot += allIn;
    player.allIn = true;
    player.hasActed = true;

    if(newBet > game.currentBet){
      game.minRaise = newBet - game.currentBet;
      game.currentBet = newBet;
      for(const p of game.players){
        if(p!==player && !p.folded && !p.allIn) p.hasActed = false;
      }
    }
  }

  await afterAction(game);
});

function applyRaise(game, player, amount){
  const add = amount - player.bet;
  player.chips -= add;
  player.bet = amount;
  player.totalContribution += add;
  game.pot += add;

  if(amount > game.currentBet){
    game.minRaise = amount - game.currentBet;
    game.currentBet = amount;
    for(const p of game.players){
      if(p!==player && !p.folded && !p.allIn) p.hasActed = false;
    }
  }
  if(player.chips===0) player.allIn = true;
  player.hasActed = true;
}

async function afterAction(game){
  const active = game.players.filter(p=>!p.folded);
  if(active.length===1){
    active[0].chips += game.pot;
    const win = game.pot;
    game.pot = 0;
    return endHand(game,
      `🏆 <b>${esc(active[0].name)}</b> برنده شد (بقیه فولد کردند)!\n💰 برد: ${win}`,
      active[0]
    );
  }

  const needAct = game.players.filter(p=>!p.folded && !p.allIn && (!p.hasActed || p.bet < game.currentBet));
  if(needAct.length===0){
    return advanceStreet(game);
  }

  const next = nextToAct(game, game.currentPlayerIndex);
  if(next >= 0){
    game.players.forEach(p=>p.raiseDraft = null);
    game.currentPlayerIndex = next;
    await updateTableUI(game);
  } else {
    await advanceStreet(game);
  }
}

/* ---------- جریان دست ---------- */
function nextActive(game, fromIdx){
  let idx = (fromIdx+1) % game.players.length;
  for(let i=0;i<game.players.length;i++){
    if(game.players[idx].chips>0) return idx;
    idx = (idx+1) % game.players.length;
  }
  return fromIdx;
}

function nextToAct(game, fromIdx){
  let idx = (fromIdx+1) % game.players.length;
  for(let i=0;i<game.players.length;i++){
    const p = game.players[idx];
    if(!p.folded && !p.allIn && p.chips>0 && (!p.hasActed || p.bet<game.currentBet)) return idx;
    idx = (idx+1) % game.players.length;
  }
  return -1;
}

function postBet(game, idx, amount){
  const p = game.players[idx];
  const a = Math.min(amount, p.chips);
  p.chips -= a;
  p.bet += a;
  p.totalContribution += a;
  game.pot += a;
  if(p.chips===0) p.allIn = true;
}

async function startHand(game){
  const active = game.players.filter(p=>p.chips>0);
  if(active.length < 2){
    game.phase = 'ended';
    return editMain(game, '🏆 بازی تمام شد! فقط یک نفر باقی مانده.');
  }

  game.handNumber++;
  game.deck = createDeck();
  game.communityCards = [];
  game.pot = 0;
  game.currentBet = 0;
  game.minRaise = game.bigBlind;

  for(const p of game.players){
    p.cards = [];
    p.bet = 0;
    p.totalContribution = 0;
    p.folded = p.chips===0;
    p.allIn = false;
    p.hasActed = false;
    p.raiseDraft = null;
  }

  let tries = 0;
  do {
    game.dealerIndex = (game.dealerIndex+1) % game.players.length;
    tries++;
  } while(game.players[game.dealerIndex].chips===0 && tries<game.players.length);

  let sbIdx, bbIdx;
  if(active.length===2){
    sbIdx = game.dealerIndex;
    bbIdx = nextActive(game, game.dealerIndex);
  } else {
    sbIdx = nextActive(game, game.dealerIndex);
    bbIdx = nextActive(game, sbIdx);
  }

  postBet(game, sbIdx, game.smallBlind);
  postBet(game, bbIdx, game.bigBlind);

  for(let round=0; round<2; round++){
    let idx = nextActive(game, game.dealerIndex);
    for(let i=0;i<active.length;i++){
      game.players[idx].cards.push(game.deck.pop());
      idx = nextActive(game, idx);
    }
  }

  game.currentBet = game.bigBlind;
  game.phase = 'preflop';
  game.currentPlayerIndex = nextToAct(game, bbIdx);
  if(game.currentPlayerIndex === -1) game.currentPlayerIndex = nextToAct(game, bbIdx);

  const failNames = [];
  for(const p of game.players){
    if(p.folded) continue;
    try{
      await bot.telegram.sendMessage(
        p.id,
        `🎴 <b>دست #${game.handNumber} — کارت‌های شما</b>\n\n<b>${handStr(p.cards)}</b>\n\n<i>/cards در گروه برای دیدن مجدد</i>`,
        {parse_mode:'HTML'}
      );
    } catch(e){
      failNames.push(p.name);
    }
  }

  if(failNames.length){
    await bot.telegram.sendMessage(
      game.chatId,
      `⚠️ ${failNames.map(esc).join('، ')} نتوانستند کارت‌ها را دریافت کنند. لطفاً در چت خصوصی به من /start بدهند.`,
      {parse_mode:'HTML'}
    );
  }

  await updateTableUI(game);
}

async function advanceStreet(game){
  for(const p of game.players){
    p.bet = 0;
    p.hasActed = false;
    p.raiseDraft = null;
  }
  game.currentBet = 0;
  game.minRaise = game.bigBlind;

  if(game.phase==='preflop'){
    game.communityCards.push(game.deck.pop(), game.deck.pop(), game.deck.pop());
    game.phase = 'flop';
  } else if(game.phase==='flop'){
    game.communityCards.push(game.deck.pop());
    game.phase = 'turn';
  } else if(game.phase==='turn'){
    game.communityCards.push(game.deck.pop());
    game.phase = 'river';
  } else if(game.phase==='river'){
    return showdown(game);
  }

  const needAct = game.players.filter(p=>!p.folded && !p.allIn);
  if(needAct.length <= 1){
    while(game.communityCards.length < 5) game.communityCards.push(game.deck.pop());
    return showdown(game);
  }

  let idx = (game.dealerIndex+1) % game.players.length;
  for(let i=0;i<game.players.length;i++){
    const p = game.players[idx];
    if(!p.folded && !p.allIn){
      game.currentPlayerIndex = idx;
      break;
    }
    idx = (idx+1) % game.players.length;
  }
  await updateTableUI(game);
}

function computeSidePots(players){
  const all = players.filter(p=>p.totalContribution>0);
  if(!all.length) return [];
  const levels = [...new Set(all.map(p=>p.totalContribution))].sort((a,b)=>a-b);
  const pots = [];
  let prev = 0;
  for(const level of levels){
    const contrib = all.filter(p=>p.totalContribution >= level);
    const amount = (level - prev) * contrib.length;
    const eligible = contrib.filter(p=>!p.folded);
    if(amount>0 && eligible.length) pots.push({amount, eligible: eligible.map(p=>p.id)});
    prev = level;
  }
  return pots;
}

async function showdown(game){
  game.phase = 'showdown';

  for(const p of game.players){
    if(!p.folded && p.cards.length===2 && game.communityCards.length>=5){
      p.hand = eval7([...p.cards, ...game.communityCards]);
      p.handName = HAND_NAMES[p.hand.cat];
    }
  }

  const L = ['🃏 <b>نمایش کارت‌ها</b>\n'];
  for(const p of game.players){
    if(p.folded) L.push(`❌ <b>${esc(p.name)}</b> — فولد`);
    else if(p.cards.length) L.push(`• <b>${esc(p.name)}</b>: ${handStr(p.cards)} — ${p.handName||'?'}`);
  }
  L.push(`\n🃏 زمین: <b>${handStr(game.communityCards)}</b>\n`);

  const pots = computeSidePots(game.players);
  for(const pot of pots){
    const elig = game.players.filter(p=>pot.eligible.includes(p.id) && !p.folded && p.hand);
    if(!elig.length) continue;

    let best = null, winners = [];
    for(const p of elig){
      if(!best || cmpHands(p.hand, best) > 0){ best = p.hand; winners = [p]; }
      else if(cmpHands(p.hand, best)===0){ winners.push(p); }
    }

    const share = Math.floor(pot.amount / winners.length);
    const rem = pot.amount - share * winners.length;
    for(let i=0;i<winners.length;i++){
      winners[i].chips += share + (i===0 ? rem : 0);
    }
    L.push(`🏆 <b>${winners.map(w=>esc(w.name)).join(' و ')}</b> — ${pot.amount} سکه`);
  }
  game.pot = 0;

  const withChips = game.players.filter(p=>p.chips>0);
  if(withChips.length === 1){
    game.phase = 'ended';
    L.push(`\n🎉 <b>${esc(withChips[0].name)}</b> قهرمان نهایی شد!`);
    await editMain(game, L.join('\n'));
    return;
  }

  await editMain(game, L.join('\n'));
  scheduleNextHand(game);
}

function scheduleNextHand(game){
  setTimeout(() => {
    const g = games.get(game.chatId);
    if(!g || g !== game) return;
    if(g.phase !== 'showdown') return;
    if(g.players.filter(p=>p.chips>0).length < 2) return;
    startHand(g);
  }, 5000);
}

async function endHand(game, text, winner){
  game.phase = 'showdown';
  const withChips = game.players.filter(p=>p.chips>0);
  if(withChips.length === 1){
    game.phase = 'ended';
    await editMain(game, text + `\n\n🎉 <b>${esc(withChips[0].name)}</b> قهرمان نهایی شد!`);
    return;
  }
  await editMain(game, text);
  scheduleNextHand(game);
}

/* ---------- سرور وب برای Render (بایند به PORT) ---------- */
const PORT = process.env.PORT || 3000;
const server = http.createServer((req, res) => {
  res.writeHead(200, {'Content-Type': 'text/plain; charset=utf-8'});
  res.end('Poker Bot is running');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`🌐 HTTP server listening on 0.0.0.0:${PORT}`);
});

/* ---------- راه‌اندازی ربات ---------- */
let launchAttempt = 0;
let stopping = false;

async function launchBot(){
  launchAttempt++;
  try {
    await bot.launch({ dropPendingUpdates: true });
    launchAttempt = 0;
    console.log('🤖 Bot launched');
  } catch(err) {
    const delay = Math.min(30000, 1000 * Math.pow(2, launchAttempt - 1));
    console.error(`Bot launch error (attempt ${launchAttempt}):`, err?.message || err);
    if(!stopping) setTimeout(launchBot, delay);
  }
}

launchBot();

process.once('SIGINT', () => {
  stopping = true;
  bot.stop('SIGINT');
});
process.once('SIGTERM', () => {
  stopping = true;
  bot.stop('SIGTERM');
});
