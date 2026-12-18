require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs');
const { Client, GatewayIntentBits, EmbedBuilder } = require('discord.js');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const TIME_ZONE = process.env.TZ || 'Asia/Bangkok';
const ENV_GUILD_ID = (process.env.GUILD_ID || '').trim();
const ENV_ANNOUNCE_CHANNEL_ID = (process.env.ANNOUNCE_CHANNEL_ID || '1583464905770532885').trim();

// โฟลเดอร์เก็บข้อมูลถาวร (เวลากิจกรรม + เช็คชื่อ + ตั้งค่าบอท)
const DATA_DIR = path.join(__dirname, 'data');
const EVENTS_FILE = path.join(DATA_DIR, 'events.json');
const ATTENDANCE_FILE = path.join(DATA_DIR, 'attendance.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    console.error(`อ่านไฟล์ ${filePath} ไม่สำเร็จ:`, err.message);
    return fallback;
  }
}

function writeJson(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function getBangkokParts(date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  // Handle midnight "24" edge case in some ICU builds
  const hour = parts.hour === '24' ? '00' : parts.hour;
  const dateStr = `${parts.year}-${parts.month}-${parts.day}`;
  const timeStr = `${hour}:${parts.minute}`;
  const fullTimeStr = `${hour}:${parts.minute}:${parts.second}`;
  return {
    dateStr,
    timeStr,
    fullTimeStr,
    dateTimeKey: `${dateStr}T${timeStr}`,
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

const defaultSettings = {
  announceChannelId: ENV_ANNOUNCE_CHANNEL_ID,
  lockedGuildId: ENV_GUILD_ID,
  portalBannerTitle: '',
  defaultEventTitle: 'กิจกรรม Airdrop',
  defaultEventMessage: 'ได้เวลากิจกรรม Airdrop แล้ว! เตรียมตัวเข้าร่วมได้เลย',
  defaultMentionEveryone: true,
};

let settingsStore = { ...defaultSettings, ...readJson(SETTINGS_FILE, {}) };
let eventsStore = readJson(EVENTS_FILE, []);
let attendanceStore = readJson(ATTENDANCE_FILE, { guilds: {} });

function getActiveChannelId(overrideId) {
  return String(overrideId || settingsStore.announceChannelId || ENV_ANNOUNCE_CHANNEL_ID).trim();
}

function getActiveLockedGuildId() {
  return String(settingsStore.lockedGuildId || ENV_GUILD_ID || '').trim();
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildPresences,
  ],
});

// แคชรายชื่อสมาชิกแยกตาม Guild ID ป้องกัน Rate Limit จาก Discord
const memberCache = new Map();
const CACHE_MS = 30 * 1000;
let lastBotError = null;

app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ส่งข้อความแจ้งเตือนกิจกรรมไปยังห้อง Discord
async function sendEventAnnouncement(event, isTest = false) {
  if (!client.isReady()) {
    throw new Error('บอทยังเชื่อมต่อไม่เสร็จสมบูรณ์ กรุณารอสักครู่');
  }

  const channelId = getActiveChannelId(event.channelId);
  const channel = await client.channels.fetch(channelId);
  if (!channel || !channel.isTextBased()) {
    throw new Error(`ไม่พบห้องข้อความ Discord ID: ${channelId} หรือบอทไม่มีสิทธิ์เข้าถึง`);
  }

  const timeLabel =
    event.mode === 'daily'
      ? `ทุกวัน เวลา ${event.time} น.`
      : `${String(event.datetime || '').replace('T', ' เวลา ')} น.`;

  const embed = new EmbedBuilder()
    .setColor(isTest ? 0x5865f2 : 0xdc2626)
    .setTitle(`🪂 ${isTest ? '[ทดสอบ] ' : ''}ถึงเวลากิจกรรม: ${event.title || settingsStore.defaultEventTitle}`)
    .setDescription(event.message || settingsStore.defaultEventMessage)
    .addFields(
      { name: '⏰ เวลาที่ตั้งไว้', value: timeLabel || '-', inline: true },
      {
        name: '🔁 รูปแบบ',
        value: event.mode === 'daily' ? 'แจ้งเตือนทุกวัน' : 'แจ้งเตือนครั้งเดียว',
        inline: true,
      }
    )
    .setFooter({ text: 'ARTEMIS • ระบบประกาศเวลากิจกรรมอัตโนมัติ' })
    .setTimestamp();

  const content = event.mentionEveryone ? '@everyone' : undefined;
  await channel.send({ content, embeds: [embed] });
}

// ตัวตรวจสอบเวลากิจกรรมอัตโนมัติ (ทำงานทุก 5 วินาที ตามเวลาประเทศไทย Asia/Bangkok)
async function checkScheduledEvents() {
  if (!client.isReady() || eventsStore.length === 0) return;

  const now = getBangkokParts();
  let changed = false;

  for (const ev of eventsStore) {
    if (!ev.enabled) continue;

    let shouldTrigger = false;
    if (ev.mode === 'daily') {
      if (ev.time === now.timeStr && ev.lastTriggeredKey !== now.dateTimeKey) {
        shouldTrigger = true;
      }
    } else if (ev.mode === 'once') {
      if (ev.datetime === now.dateTimeKey && ev.lastTriggeredKey !== now.dateTimeKey) {
        shouldTrigger = true;
      }
    }

    if (shouldTrigger) {
      ev.lastTriggeredKey = now.dateTimeKey;
      ev.lastSentAt = new Date().toISOString();
      if (ev.mode === 'once') {
        ev.enabled = false;
      }
      changed = true;
      writeJson(EVENTS_FILE, eventsStore);

      try {
        await sendEventAnnouncement(ev, false);
        console.log(`📢 แจ้งเตือนกิจกรรม "${ev.title}" ไปยังห้อง ${getActiveChannelId(ev.channelId)} แล้ว (${now.dateTimeKey})`);
      } catch (err) {
        console.error(`❌ ส่งแจ้งเตือนกิจกรรม "${ev.title}" ไม่สำเร็จ:`, err.message);
      }
    }
  }

  if (changed) {
    writeJson(EVENTS_FILE, eventsStore);
  }
}

setInterval(checkScheduledEvents, 5000);

client.once('ready', () => {
  lastBotError = null;
  console.log(`✅ บอทออนไลน์แล้วในชื่อ: ${client.user.tag}`);
  console.log(`📌 บอทอยู่ใน ${client.guilds.cache.size} เซิร์ฟเวอร์`);
  console.log(`📢 ห้องแจ้งเตือนกิจกรรมเริ่มต้น: ${getActiveChannelId()}`);
  checkScheduledEvents();
});

client.on('error', (err) => {
  lastBotError = err.message;
  console.error('Discord client error:', err.message);
});

// ==================== API: สถานะบอทและการตั้งค่า ====================

app.get('/api/health', (req, res) => {
  res.json({ ok: true, botReady: client.isReady(), time: new Date().toISOString() });
});

app.get('/api/status', (req, res) => {
  const now = getBangkokParts();
  res.json({
    ready: client.isReady(),
    botTag: client.isReady() ? client.user.tag : null,
    botAvatar: client.isReady() ? client.user.displayAvatarURL({ size: 128 }) : null,
    ping: client.isReady() ? Math.max(0, Math.round(client.ws.ping)) : null,
    guildCount: client.isReady() ? client.guilds.cache.size : 0,
    uptimeSeconds: client.isReady() ? Math.floor((client.uptime || 0) / 1000) : 0,
    announceChannelId: getActiveChannelId(),
    timeZone: TIME_ZONE,
    serverDate: now.dateStr,
    serverTime: now.fullTimeStr,
    lastError: lastBotError,
  });
});

app.get('/api/settings', (req, res) => {
  res.json({
    announceChannelId: getActiveChannelId(),
    lockedGuildId: getActiveLockedGuildId(),
    portalBannerTitle: settingsStore.portalBannerTitle || '',
    defaultEventTitle: settingsStore.defaultEventTitle || 'กิจกรรม Airdrop',
    defaultEventMessage: settingsStore.defaultEventMessage || defaultSettings.defaultEventMessage,
    defaultMentionEveryone: Boolean(settingsStore.defaultMentionEveryone),
    hasTokenConfigured: Boolean(process.env.DISCORD_TOKEN && process.env.DISCORD_TOKEN.trim()),
    timeZone: TIME_ZONE,
  });
});

app.put('/api/settings', (req, res) => {
  const body = req.body || {};

  if (typeof body.announceChannelId === 'string') {
    const cleaned = body.announceChannelId.trim();
    if (!/^\d{15,22}$/.test(cleaned)) {
      return res.status(400).json({ error: 'Channel ID ต้องเป็นตัวเลข 15–22 หลัก' });
    }
    settingsStore.announceChannelId = cleaned;
  }

  if (typeof body.lockedGuildId === 'string') {
    const cleaned = body.lockedGuildId.trim();
    if (cleaned && !/^\d{15,22}$/.test(cleaned)) {
      return res.status(400).json({ error: 'Server ID (Guild ID) ต้องเป็นตัวเลข 15–22 หลัก หรือเว้นว่างไว้' });
    }
    settingsStore.lockedGuildId = cleaned;
  }

  if (typeof body.portalBannerTitle === 'string') {
    settingsStore.portalBannerTitle = body.portalBannerTitle.trim().slice(0, 80);
  }
  if (typeof body.defaultEventTitle === 'string' && body.defaultEventTitle.trim()) {
    settingsStore.defaultEventTitle = body.defaultEventTitle.trim().slice(0, 80);
  }
  if (typeof body.defaultEventMessage === 'string' && body.defaultEventMessage.trim()) {
    settingsStore.defaultEventMessage = body.defaultEventMessage.trim().slice(0, 500);
  }
  if (typeof body.defaultMentionEveryone === 'boolean') {
    settingsStore.defaultMentionEveryone = body.defaultMentionEveryone;
  }

  writeJson(SETTINGS_FILE, settingsStore);
  res.json({ ok: true, settings: settingsStore });
});

app.post('/api/settings/test-channel', async (req, res) => {
  try {
    const channelId = getActiveChannelId(req.body?.channelId);
    await sendEventAnnouncement(
      {
        title: settingsStore.defaultEventTitle || 'กิจกรรม Airdrop',
        mode: 'daily',
        time: getBangkokParts().timeStr,
        channelId,
        message: `ทดสอบการเชื่อมต่อแจ้งเตือนจากหน้าตั้งค่าบอท (ห้อง ${channelId})`,
        mentionEveryone: false,
      },
      true
    );
    res.json({ ok: true, message: `ส่งข้อความทดสอบไปยังห้อง #${channelId} สำเร็จแล้ว` });
  } catch (err) {
    res.status(500).json({ error: `ส่งทดสอบไม่สำเร็จ: ${err.message}` });
  }
});

// ==================== API: เซิร์ฟเวอร์และสมาชิก ====================

app.get('/api/guilds', async (req, res) => {
  try {
    if (!client.isReady()) {
      return res.status(503).json({ error: 'บอทยังเชื่อมต่อไม่เสร็จสมบูรณ์ กรุณารอสักครู่แล้วลองใหม่' });
    }

    const lockedGuildId = getActiveLockedGuildId();
    if (lockedGuildId) {
      const guild = await client.guilds.fetch(lockedGuildId);
      return res.json({
        locked: true,
        guilds: [
          {
            id: guild.id,
            name: guild.name,
            icon: guild.iconURL({ size: 128 }),
            memberCount: guild.memberCount,
          },
        ],
      });
    }

    const guilds = client.guilds.cache.map((g) => ({
      id: g.id,
      name: g.name,
      icon: g.iconURL({ size: 128 }),
      memberCount: g.memberCount,
    }));

    res.json({ locked: false, guilds });
  } catch (error) {
    console.error('Error fetching guilds:', error);
    res.status(500).json({ error: 'ไม่สามารถดึงรายชื่อเซิร์ฟเวอร์ได้ กรุณาตรวจสอบ Token หรือ Guild ID' });
  }
});

app.get('/api/members', async (req, res) => {
  try {
    if (!client.isReady()) {
      return res.status(503).json({ error: 'บอทยังเชื่อมต่อไม่เสร็จสมบูรณ์ กรุณารอสักครู่แล้วลองใหม่' });
    }

    const lockedGuildId = getActiveLockedGuildId();
    let targetGuildId = lockedGuildId || String(req.query.guildId || '').trim();
    if (!targetGuildId) {
      const firstGuild = client.guilds.cache.first();
      if (!firstGuild) {
        return res.status(404).json({ error: 'ยังไม่ได้เชิญบอทเข้าเซิร์ฟเวอร์ Discord ใดๆ' });
      }
      targetGuildId = firstGuild.id;
    }

    const now = Date.now();
    const waitTime = req.query.force === 'true' ? 5000 : CACHE_MS;
    const cached = memberCache.get(targetGuildId);
    if (cached && now - cached.lastFetch < waitTime) {
      return res.json(cached.data);
    }

    const guild = await client.guilds.fetch(targetGuildId);
    const members = await guild.members.fetch();

    const memberList = members.map((member) => ({
      id: member.id,
      username: member.user.username,
      displayName: member.displayName,
      avatar: member.user.displayAvatarURL({ size: 128 }),
      bot: member.user.bot,
      status: member.presence?.status || 'offline',
      joinedAt: member.joinedAt,
      roles: member.roles.cache
        .filter((role) => role.name !== '@everyone')
        .sort((a, b) => b.position - a.position)
        .map((role) => ({
          name: role.name,
          color: role.hexColor === '#000000' ? '#94a3b8' : role.hexColor,
        })),
    }));

    const statusOrder = { online: 0, idle: 1, dnd: 2, offline: 3 };
    memberList.sort((a, b) => {
      if (statusOrder[a.status] !== statusOrder[b.status]) {
        return statusOrder[a.status] - statusOrder[b.status];
      }
      return a.displayName.localeCompare(b.displayName, 'th');
    });

    const payload = {
      guildId: guild.id,
      guildName: guild.name,
      guildIcon: guild.iconURL({ size: 128 }),
      totalMembers: memberList.length,
      onlineCount: memberList.filter((m) => m.status !== 'offline').length,
      humanCount: memberList.filter((m) => !m.bot).length,
      botCount: memberList.filter((m) => m.bot).length,
      updatedAt: new Date().toISOString(),
      members: memberList,
    };

    memberCache.set(targetGuildId, { data: payload, lastFetch: now });
    res.json(payload);
  } catch (error) {
    console.error('Error fetching members:', error);
    res.status(500).json({
      error: 'ไม่สามารถดึงรายชื่อสมาชิกได้ กรุณาเปิด "Server Members Intent" และ "Presence Intent" ใน Discord Developer Portal',
    });
  }
});

// ==================== API: ประกาศเวลากิจกรรม (Airdrop) ====================

app.get('/api/events', (req, res) => {
  const now = getBangkokParts();
  res.json({
    defaultChannelId: getActiveChannelId(),
    serverDate: now.dateStr,
    serverTime: now.fullTimeStr,
    timeZone: TIME_ZONE,
    events: eventsStore,
  });
});

app.post('/api/events', (req, res) => {
  const { title, mode, time, datetime, channelId, message, mentionEveryone } = req.body || {};

  const eventMode = mode === 'once' ? 'once' : 'daily';
  if (eventMode === 'daily' && !/^\d{2}:\d{2}$/.test(time || '')) {
    return res.status(400).json({ error: 'กรุณาระบุเวลาให้ถูกต้อง (เช่น 20:00)' });
  }
  if (eventMode === 'once' && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(datetime || '')) {
    return res.status(400).json({ error: 'กรุณาระบุวันและเวลาให้ถูกต้อง' });
  }

  const newEvent = {
    id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    title: String(title || settingsStore.defaultEventTitle || 'กิจกรรม Airdrop').trim(),
    mode: eventMode,
    time: eventMode === 'daily' ? time : '',
    datetime: eventMode === 'once' ? datetime : '',
    channelId: getActiveChannelId(channelId),
    message: String(message || settingsStore.defaultEventMessage).trim(),
    mentionEveryone: typeof mentionEveryone === 'boolean' ? mentionEveryone : Boolean(settingsStore.defaultMentionEveryone),
    enabled: true,
    lastTriggeredKey: null,
    lastSentAt: null,
    createdAt: new Date().toISOString(),
  };

  eventsStore.push(newEvent);
  writeJson(EVENTS_FILE, eventsStore);
  res.status(201).json({ event: newEvent });
});

app.patch('/api/events/:id', (req, res) => {
  const ev = eventsStore.find((item) => item.id === req.params.id);
  if (!ev) return res.status(404).json({ error: 'ไม่พบรายการเวลากิจกรรมนี้' });

  const body = req.body || {};
  if (typeof body.enabled === 'boolean') {
    ev.enabled = body.enabled;
    if (ev.enabled && ev.mode === 'once') ev.lastTriggeredKey = null;
  }
  if (typeof body.title === 'string' && body.title.trim()) ev.title = body.title.trim();
  if (typeof body.message === 'string') ev.message = body.message.trim();
  if (typeof body.channelId === 'string' && body.channelId.trim()) ev.channelId = body.channelId.trim();
  if (typeof body.mentionEveryone === 'boolean') ev.mentionEveryone = body.mentionEveryone;
  if (body.mode === 'daily' && /^\d{2}:\d{2}$/.test(body.time || '')) {
    ev.mode = 'daily';
    ev.time = body.time;
    ev.datetime = '';
  } else if (body.mode === 'once' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(body.datetime || '')) {
    ev.mode = 'once';
    ev.datetime = body.datetime;
    ev.time = '';
    ev.lastTriggeredKey = null;
  }

  writeJson(EVENTS_FILE, eventsStore);
  res.json({ event: ev });
});

app.delete('/api/events/:id', (req, res) => {
  const index = eventsStore.findIndex((item) => item.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'ไม่พบรายการเวลากิจกรรมนี้' });

  eventsStore.splice(index, 1);
  writeJson(EVENTS_FILE, eventsStore);
  res.json({ ok: true });
});

app.post('/api/events/test-default', async (req, res) => {
  const body = req.body || {};
  const channelId = getActiveChannelId(body.channelId);
  try {
    await sendEventAnnouncement(
      {
        title: body.title || settingsStore.defaultEventTitle || 'กิจกรรม Airdrop',
        mode: 'daily',
        time: body.time || getBangkokParts().timeStr,
        channelId,
        message: body.message || settingsStore.defaultEventMessage,
        mentionEveryone: Boolean(body.mentionEveryone),
      },
      true
    );
    res.json({ ok: true, message: `ส่งข้อความทดสอบไปยังห้อง #${channelId} เรียบร้อยแล้ว` });
  } catch (err) {
    res.status(500).json({ error: `ส่งแจ้งเตือนไม่สำเร็จ: ${err.message}` });
  }
});

app.post('/api/events/:id/test', async (req, res) => {
  const ev = eventsStore.find((item) => item.id === req.params.id);
  if (!ev) return res.status(404).json({ error: 'ไม่พบรายการเวลากิจกรรมนี้' });

  try {
    await sendEventAnnouncement(ev, true);
    res.json({ ok: true, message: `ส่งข้อความทดสอบไปยังห้อง #${getActiveChannelId(ev.channelId)} เรียบร้อยแล้ว` });
  } catch (err) {
    res.status(500).json({ error: `ส่งแจ้งเตือนไม่สำเร็จ: ${err.message}` });
  }
});

// ==================== API: เช็คชื่อ (ลากวางซ้าย -> ขวา) ====================

function getGuildAttendance(guildId) {
  const key = guildId || 'default';
  if (!attendanceStore.guilds[key]) {
    attendanceStore.guilds[key] = {
      title: 'เช็คชื่อกิจกรรม Airdrop',
      slots: Array.from({ length: 15 }, () => null),
      updatedAt: new Date().toISOString(),
    };
  }
  return attendanceStore.guilds[key];
}

app.get('/api/attendance', (req, res) => {
  const guildId = String(req.query.guildId || 'default').trim();
  const record = getGuildAttendance(guildId);
  res.json({
    guildId,
    defaultChannelId: getActiveChannelId(),
    ...record,
  });
});

app.put('/api/attendance', (req, res) => {
  const { guildId, title, slots } = req.body || {};
  const key = String(guildId || 'default').trim();

  if (!Array.isArray(slots)) {
    return res.status(400).json({ error: 'ข้อมูลช่องเช็คชื่อไม่ถูกต้อง' });
  }

  attendanceStore.guilds[key] = {
    title: String(title || 'เช็คชื่อกิจกรรม Airdrop').trim(),
    slots: slots.slice(0, 200),
    updatedAt: new Date().toISOString(),
  };

  writeJson(ATTENDANCE_FILE, attendanceStore);
  res.json({ ok: true, ...attendanceStore.guilds[key] });
});

app.post('/api/attendance/send-discord', async (req, res) => {
  try {
    if (!client.isReady()) {
      return res.status(503).json({ error: 'บอทยังเชื่อมต่อไม่เสร็จสมบูรณ์' });
    }

    const { guildId, channelId } = req.body || {};
    const record = getGuildAttendance(String(guildId || 'default').trim());
    const targetChannelId = getActiveChannelId(channelId);

    const checkedEntries = [];
    record.slots.forEach((member, idx) => {
      if (member) {
        checkedEntries.push(`${idx + 1}. **${member.displayName}** (<@${member.id}>) — \`${member.checkedAt || '-'}\``);
      }
    });

    if (checkedEntries.length === 0) {
      return res.status(400).json({ error: 'ยังไม่มีรายชื่อที่เช็คชื่อในตารางฝั่งขวา' });
    }

    const channel = await client.channels.fetch(targetChannelId);
    if (!channel || !channel.isTextBased()) {
      return res.status(404).json({ error: `ไม่พบห้อง Discord ID: ${targetChannelId}` });
    }

    const description = checkedEntries.join('\n').slice(0, 4000);
    const embed = new EmbedBuilder()
      .setColor(0x23a55a)
      .setTitle(`📋 สรุปการเช็คชื่อ: ${record.title}`)
      .setDescription(description)
      .addFields({ name: '👥 ผู้เข้าร่วมทั้งหมด', value: `${checkedEntries.length} คน`, inline: true })
      .setFooter({ text: 'ARTEMIS • ระบบเช็คชื่ออัตโนมัติ' })
      .setTimestamp();

    await channel.send({ embeds: [embed] });
    res.json({ ok: true, message: `ส่งสรุปเช็คชื่อ (${checkedEntries.length} คน) ไปยังห้อง #${targetChannelId} เรียบร้อยแล้ว` });
  } catch (err) {
    res.status(500).json({ error: `ส่งสรุปเข้า Discord ไม่สำเร็จ: ${err.message}` });
  }
});

if (!process.env.DISCORD_TOKEN) {
  console.error('❌ ไม่พบ DISCORD_TOKEN ในไฟล์ .env');
  lastBotError = 'ไม่พบ DISCORD_TOKEN ในไฟล์ .env';
} else {
  client.login(process.env.DISCORD_TOKEN).catch((err) => {
    lastBotError = err.message;
    console.error('❌ เชื่อมต่อบอทไม่สำเร็จ กรุณาตรวจสอบ DISCORD_TOKEN และ Intents:', err.message);
  });
}

app.listen(PORT, () => {
  console.log(`🌐 ARTEMIS Discord Member Portal เปิดใช้งานแล้วที่ http://localhost:${PORT}`);
});
