require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const http = require('http');
const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const { initializeApp, cert, getApps } = require('firebase-admin/app');
const { getMessaging } = require('firebase-admin/messaging');
const fs = require('fs');
const path = require('path');

// ==========================================
// 🟢 0. Environment & Security Config
// ==========================================
const MONGO_URI = (process.env.MONGO_URI || '').trim().replace(/^['"]|['"]$/g, '');
console.log('🔍 MONGO_URI Loaded:', MONGO_URI ? 'YES ✅' : 'MISSING ❌');
const JWT_SECRET = process.env.JWT_SECRET || 'greenland_super_secret_jwt_key_change_me';
const DEV_ID = (process.env.DEV_ID || '').trim();
const DEV_PASS = (process.env.DEV_PASS || process.env.DEV_PASSWORD || '').trim();
console.log('🔐 Developer Auth Loaded from .env:', DEV_ID && DEV_PASS ? 'YES ✅' : 'MISSING ❌');
// সব Flutter পার্ট আপডেট হয়ে গেলে .env ফাইলে ENFORCE_JWT=true করে দেবেন
const ENFORCE_JWT = process.env.ENFORCE_JWT === 'true';

// ==========================================
// 🟢 1. Firebase Admin Setup (Server-Side Push)
// ==========================================
let isFirebaseReady = false;
try {
  let serviceAccount = null;
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    // Render.com-এ Environment Variable থেকে লোড করার জন্য
    serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  } else {
    // নিজের পিসিতে server.js-এর পাশেই service-account.json রাখলে অটো লোড হবে
    const possiblePaths = [
      path.join(__dirname, 'service-account.json'),
      '/etc/secrets/service-account.json',
    ];
    const foundPath = possiblePaths.find((p) => fs.existsSync(p));
    if (foundPath) {
      serviceAccount = JSON.parse(fs.readFileSync(foundPath, 'utf8'));
    }
  }

  if (serviceAccount && !getApps().length) {
    initializeApp({
      credential: cert(serviceAccount),
    });
    isFirebaseReady = true;
    console.log('✅ Firebase Admin Initialized for Push Notifications!');
  } else {
    console.log('⚠️ service-account.json পাওয়া যায়নি—Push Notification আপাতত বন্ধ থাকবে।');
  }
} catch (e) {
  console.log('❌ Firebase Admin Init Error:', e.message);
}

// 🟢 ডিভাইস টোকেন ও টপিক—দুটোতেই হাই-প্রায়োরিটি পুশ পাঠানোর ফাংশন
async function sendPushNotification(target, title, body, type, isTopicOverride = null) {
  try {
    if (!isFirebaseReady || !target) return;
    let cleanTarget = String(target).trim();
    if (!cleanTarget) return;
    if (cleanTarget === 'admin_token') cleanTarget = 'admin';

    const isTopic =
      isTopicOverride !== null
        ? Boolean(isTopicOverride)
        : !cleanTarget.includes(':') && cleanTarget.length < 100;

    // Data-only high priority message যাতে অ্যাপ কিল থাকলেও Flutter-এর কাস্টম সাউন্ড ও কল স্ক্রিন কাজ করে
    const message = {
      android: { priority: 'high' },
      data: {
        title: String(title || 'Greenland Alert'),
        body: String(body || 'New notification'),
        type: String(type || 'alert'),
        status: 'done',
      },
    };

    if (isTopic) {
      message.topic = cleanTarget.replace(/[^a-zA-Z0-9-_.~%]+/g, '_');
    } else {
      message.token = cleanTarget;
    }

    await getMessaging().send(message);
    console.log(`✅ Push sent (${isTopic ? 'topic' : 'token'}): ${title}`);
  } catch (e) {
    console.log('Push Notification Error:', e.message);
  }
}

// সেফ ObjectId চেকার (500 CastError রোধ করার জন্য)
const isValidObjectId = (id) =>
  typeof id === 'string' && /^[a-fA-F0-9]{24}$/.test(id) && mongoose.Types.ObjectId.isValid(id);

const app = express();
const server = http.createServer(app);
app.get('/ping', (req, res) => {
  res.status(200).send('OK');
});

// ==========================================
// 🟢 2. Middleware & Optional JWT Guard
// ==========================================
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

function authGuard(req, res, next) {
  if (!ENFORCE_JWT) return next();
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Unauthorized: Token missing' });
  try {
    req.authUser = jwt.verify(token, JWT_SECRET);
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Unauthorized: Invalid or expired token' });
  }
}

// ==========================================
// 🟢 3. Socket.io Setup (Real-time Sync & Arena)
// ==========================================
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'] },
});
const onlineUsers = new Map();

io.on('connection', (socket) => {
  console.log('🔵 New User Connected to Socket:', socket.id);

  // মিটিং / লাইভ এরিনা রুম (join_room এবং joinRoom দুটোই সাপোর্ট করবে)
  const handleJoinRoom = (roomId) => {
    if (!roomId) return;
    socket.join(String(roomId));
    console.log(`User joined room: ${roomId}`);
  };
  socket.on('join_room', handleJoinRoom);
  socket.on('joinRoom', handleJoinRoom);

  // স্কুল লাইভ সিঙ্ক (পুরনো আইডি নিয়ে কানেক্ট করলেও অটো নতুন আইডি পুশ করবে)
  socket.on('join_school_room', async (payload) => {
    let schoolId = typeof payload === 'string' ? payload : payload?.schoolId;
    let userId = typeof payload === 'object' ? payload?.userId : null;
    const role = typeof payload === 'object' ? payload?.role : null;

    if (schoolId) {
      try {
        const redirect = await getDynamicModel('uid_redirects').findOne({ oldUid: String(schoolId) });
        if (redirect && redirect.newUid && redirect.newUid !== String(schoolId)) {
          const oldId = String(schoolId);
          schoolId = String(redirect.newUid);
          if (userId && String(userId) === oldId) userId = schoolId;
          socket.emit('uid_changed', { oldUid: oldId, newUid: schoolId });
        }
      } catch (_) {}
      socket.join(String(schoolId));
    }
    if (userId) socket.join(String(userId));
    if (role === 'admin' && schoolId) socket.join(`${schoolId}_admin`);

    if (schoolId) {
      School.updateOne({ uid: String(schoolId) }, { $set: { lastOnline: Date.now() } }).catch(() => {});
      if (role) {
        onlineUsers.set(socket.id, {
          schoolId: String(schoolId),
          userId: String(userId || schoolId),
          role: String(role).toLowerCase(),
          connectedAt: Date.now(),
        });
      }
    }
    console.log(`User joined school room: ${schoolId} (${userId || 'anon'})`);
  });

  socket.on('send_message', (data) => {
    if (data && data.roomId) {
      io.to(String(data.roomId)).emit('receive_message', data);
    }
  });

  socket.on('disconnect', () => {
    onlineUsers.delete(socket.id);
    console.log('🔴 User Disconnected:', socket.id);
  });
});

// ==========================================
// 🟢 4. Dynamic Model Generator & Explicit Models
// ==========================================
const getDynamicModel = (collectionName) => {
  if (mongoose.models[collectionName]) return mongoose.models[collectionName];
  const schema = new mongoose.Schema({}, { strict: false, versionKey: false });
  return mongoose.model(collectionName, schema, collectionName);
};

const schoolSchema = new mongoose.Schema({ uid: String }, { strict: false, versionKey: false });
const School = mongoose.models.School || mongoose.model('School', schoolSchema, 'School');

const studentSchema = new mongoose.Schema({ schoolId: String, docId: String }, { strict: false, versionKey: false });
const Student = mongoose.models.Student || mongoose.model('Student', studentSchema, 'students');

const teacherSchema = new mongoose.Schema({ schoolId: String, docId: String }, { strict: false, versionKey: false });
const Teacher = mongoose.models.Teacher || mongoose.model('Teacher', teacherSchema, 'teachers');

// ==========================================
// 🟢 5. MongoDB Connection (Cloud + Local PC Safe)
// ==========================================
mongoose
  .connect(MONGO_URI)
  .then(() => {
    console.log('✅ MongoDB Connected Successfully!');

    // Replica Set (Atlas) হলে Change Stream চলবে; লোকাল পিসি Standalone MongoDB হলে ক্র্যাশ করবে না
    try {
      const changeStream = School.watch([], { fullDocument: 'updateLookup' });
      changeStream.on('change', (change) => {
        if (change.fullDocument && change.fullDocument.uid) {
          io.to(change.fullDocument.uid).emit('data_updated', { type: 'school_data' });
        }
      });
      changeStream.on('error', (err) => {
        console.log('ℹ️ Change Stream skipped (Standalone Local MongoDB):', err.message);
      });
    } catch (e) {
      console.log('ℹ️ Change Stream not active on standalone MongoDB.');
    }
  })
  .catch((err) => console.log('❌ DB Connection Error:', err));

// ==========================================
// 🟢 6. PUSH NOTIFICATION ENDPOINT (Flutter থেকে কল হবে)
// ==========================================
app.post('/api/send-push', authGuard, async (req, res) => {
  try {
    const { target, isTopic, title, body, type } = req.body;
    if (!target) return res.status(400).json({ error: 'Target is required' });
    await sendPushNotification(target, title, body, type, isTopic);
    res.status(200).json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 🟢 7. DEVELOPER LOGIN & GLOBAL SETTINGS
// ==========================================
const DeveloperSettings = getDynamicModel('developer_settings');

app.post('/api/developer/login', (req, res) => {
  const { devId, password } = req.body;
  if (!DEV_ID || !DEV_PASS) {
    return res.status(500).json({ success: false, error: 'Developer credentials missing in server .env!' });
  }
  if (String(devId || '').trim() === DEV_ID && String(password || '').trim() === DEV_PASS) {
    const token = jwt.sign({ role: 'super_admin', devId: DEV_ID }, JWT_SECRET, { expiresIn: '12h' });
    return res.status(200).json({ success: true, token });
  }
  return res.status(401).json({ success: false, error: 'Invalid Developer Credentials!' });
});

app.get('/api/developer/status', authGuard, (req, res) => {
  let admins = 0, teachers = 0, students = 0;
  const uniqueUsers = new Set();

  for (const u of onlineUsers.values()) {
    const key = `${u.schoolId || ''}_${u.role || ''}_${u.userId || ''}`;
    if (uniqueUsers.has(key)) continue;
    uniqueUsers.add(key);

    if (u.role === 'admin') admins++;
    else if (u.role === 'teacher') teachers++;
    else if (u.role === 'student') students++;
  }

  res.status(200).json({
    server: 'Online',
    dbConnected: mongoose.connection.readyState === 1,
    uptimeSeconds: Math.floor(process.uptime()),
    onlineUsers: {
      total: admins + teachers + students,
      admins,
      teachers,
      students,
    },
    timestamp: Date.now(),
  });
});

// 🟢 সুপার অ্যাডমিন ফিল্টারের জন্য সব স্কুলের Student, Teacher, Total Spent ও Failed Count একসাথে
app.get('/api/developer/admin-stats', authGuard, async (req, res) => {
  try {
    const [studentAgg, teacherAgg, payments] = await Promise.all([
      Student.aggregate([
        { $match: { isDeleted: { $ne: true }, name: { $type: 'string', $regex: /\S/ } } },
        { $group: { _id: '$schoolId', count: { $sum: 1 } } },
      ]),
      Teacher.aggregate([
        { $match: { isDeleted: { $ne: true }, name: { $type: 'string', $regex: /\S/ } } },
        { $group: { _id: '$schoolId', count: { $sum: 1 } } },
      ]),
      getDynamicModel('subscription_payments')
        .find({}, { schoolId: 1, status: 1, amount: 1, paidAmount: 1 })
        .lean(),
    ]);

    const stats = {};
    const ensureSchool = (sid) => {
      const key = String(sid || '').trim();
      if (!key) return null;
      if (!stats[key]) {
        stats[key] = { studentCount: 0, teacherCount: 0, totalSpent: 0, successCount: 0, failedCount: 0 };
      }
      return stats[key];
    };

    for (const s of studentAgg) {
      const entry = ensureSchool(s._id);
      if (entry) entry.studentCount = s.count || 0;
    }

    for (const t of teacherAgg) {
      const entry = ensureSchool(t._id);
      if (entry) entry.teacherCount = t.count || 0;
    }

    for (const p of payments) {
      const entry = ensureSchool(p.schoolId);
      if (!entry) continue;
      const st = String(p.status ?? 'success').toLowerCase().trim();
      const rawAmt = String(p.amount ?? p.paidAmount ?? '0').replace(/[^0-9.-]/g, '');
      const amt = parseFloat(rawAmt) || 0;

      if (st.includes('fail') || st.includes('cancel') || st.includes('reject') || st.includes('error')) {
        entry.failedCount += 1;
      } else if (st.includes('pend') || st.includes('init') || st.includes('create')) {
        // pending
      } else {
        entry.successCount += 1;
        entry.totalSpent += amt;
      }
    }

    res.status(200).json(stats);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/developer_settings/global', async (req, res) => {
  try {
    let settings = await DeveloperSettings.findOne({ docId: 'global' });
    if (!settings) {
      settings = new DeveloperSettings({ docId: 'global' });
      await settings.save();
    }
    res.json(settings);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/developer_settings/global', authGuard, async (req, res) => {
  try {
    const updated = await DeveloperSettings.findOneAndUpdate(
      { docId: 'global' },
      { $set: req.body },
      { new: true, upsert: true }
    );
    io.emit('global_settings_updated', updated);

    if (req.body.developerNotice && req.body.developerNotice.isActive) {
      sendPushNotification('all_users', 'Important System Notice 🚀', req.body.developerNotice.text, 'global_notice', true);
    }
    if (req.body.globalCoupons || req.body.milestoneCoupons) {
      sendPushNotification('all_admins', 'New Special Offer! 🎁', 'A new discount coupon is available. Check your Rewards section now!', 'coupon', true);
    }

    res.json(updated || {});
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/settings', authGuard, async (req, res) => {
  try {
    const SettingsModel = getDynamicModel('settings');
    const settingsData = await SettingsModel.find({});
    res.status(200).json(settingsData);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==========================================
// 🟢 8. ADMIN & USER MANAGEMENT
// ==========================================
async function autoUnblockIfExpired(schoolDoc) {
  if (!schoolDoc || schoolDoc.isBlocked !== true) return schoolDoc;
  const until = Number(schoolDoc.suspendUntil || 0);
  if (until > 0 && Date.now() >= until) {
    await School.updateOne(
      { _id: schoolDoc._id },
      { $set: { isBlocked: false, status: 'active' }, $unset: { suspendUntil: '', suspendReason: '', blockScope: '' } }
    );
    schoolDoc.isBlocked = false;
    schoolDoc.status = 'active';
    schoolDoc.suspendUntil = undefined;
    schoolDoc.suspendReason = undefined;
    schoolDoc.blockScope = undefined;
  }
  return schoolDoc;
}

app.get('/api/users', authGuard, async (req, res) => {
  try {
    const users = await School.find(req.query);
    for (let u of users) {
      await autoUnblockIfExpired(u);
    }
    res.status(200).json(users);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/users/:uid', async (req, res) => {
  try {
    let school = await School.findOne({ uid: req.params.uid });
    if (!school && isValidObjectId(req.params.uid)) {
      school = await School.findById(req.params.uid);
    }
    if (school) {
      await autoUnblockIfExpired(school);
      res.status(200).json(school);
    } else {
      res.status(404).json({ message: 'User not found' });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function calculateReadableEndDate(uid, updateData) {
  if (updateData.end_date) {
    let parsedDate = new Date(updateData.end_date);
    if (!isNaN(parsedDate)) {
      return parsedDate.toISOString();
    }
  }

  if (updateData.currentPlan) {
    let planName = updateData.currentPlan.toLowerCase();
    let addedDays = 30;
    if (planName.includes('7 days') || planName.includes('week') || planName.includes('49')) addedDays = 7;
    if (planName.includes('3 months')) addedDays = 90;
    if (planName.includes('1 year') || planName.includes('1499')) addedDays = 365;

    const currentSchool = await School.findOne({ uid });
    let baseDate = new Date();

    if (currentSchool && currentSchool.end_date) {
      let existingDate = new Date(currentSchool.end_date);
      if (!isNaN(existingDate) && existingDate > baseDate) {
        baseDate = existingDate;
      }
    }

    baseDate.setDate(baseDate.getDate() + addedDays);
    return baseDate.toISOString();
  }

  return updateData.end_date;
}

app.put('/api/users/:uid', authGuard, async (req, res) => {
  try {
    let updateData = { ...req.body, uid: req.params.uid };

    if (updateData.end_date || updateData.currentPlan) {
      updateData.end_date = await calculateReadableEndDate(req.params.uid, updateData);
    }

    const updated = await School.findOneAndUpdate(
      { uid: req.params.uid },
      { $set: updateData },
      { new: true, upsert: true }
    );

    io.to(req.params.uid).emit('data_updated', { type: 'school_data' });
    io.emit('user_plan_updated', updated);

    if (updateData.isBlocked === true) {
      sendPushNotification(req.params.uid, 'Account Suspended 🚫', 'Your account has been suspended by the Super Admin.', 'alert');
    } else if (updateData.isBlocked === false) {
      sendPushNotification(req.params.uid, 'Account Unblocked ✅', 'Your account restrictions have been lifted.', 'alert');
    }

    res.json({ success: true, data: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/users/:uid', authGuard, async (req, res) => {
  try {
    const prevSchool = await School.findOne({ uid: req.params.uid });
    const wasBlocked = prevSchool?.isBlocked === true || prevSchool?.status === 'blocked';

    let updateData = { ...req.body, uid: req.params.uid };

    if (updateData.end_date || updateData.currentPlan) {
      updateData.end_date = await calculateReadableEndDate(req.params.uid, updateData);
    }

    let setObj = {};
    let unsetObj = {};
    for (let key in updateData) {
      if (updateData[key] === null) unsetObj[key] = '';
      else setObj[key] = updateData[key];
    }

    const finalUpdate = {};
    if (Object.keys(setObj).length > 0) finalUpdate.$set = setObj;
    if (Object.keys(unsetObj).length > 0) finalUpdate.$unset = unsetObj;

    const updated = await School.findOneAndUpdate(
      { uid: req.params.uid },
      finalUpdate,
      { new: true, upsert: true }
    );

    io.to(req.params.uid).emit('data_updated', { type: 'school_data' });
    io.emit('user_plan_updated', updated);

    if (updateData.isBlocked === true && !wasBlocked) {
      const reasonMsg = updateData.suspendReason
        ? `Your account has been suspended. Reason: ${updateData.suspendReason}`
        : 'Your account has been suspended by the Super Admin.';
      sendPushNotification(req.params.uid, 'Account Suspended 🚫', reasonMsg, 'alert');
    } else if (updateData.isBlocked === false && wasBlocked) {
      sendPushNotification(req.params.uid, 'Account Unblocked ✅', 'Your account restrictions have been lifted.', 'alert');
    }

    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
// 🟢 বন্ধ থাকা ফোনের জন্য অটো-আইডি চেক API (অ্যাপ খুললেই কল হবে)
app.get('/api/resolve-uid/:uid', async (req, res) => {
  try {
    const requestedUid = String(req.params.uid || '').trim();
    if (!requestedUid) return res.json({ changed: false, uid: requestedUid });

    const UidRedirect = getDynamicModel('uid_redirects');
    const redirect = await UidRedirect.findOne({ oldUid: requestedUid });
    if (redirect && redirect.newUid && redirect.newUid !== requestedUid) {
      return res.status(200).json({ changed: true, oldUid: requestedUid, newUid: redirect.newUid });
    }
    return res.status(200).json({ changed: false, uid: requestedUid });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 🟢 ডেভেলপার প্যানেল থেকে User ID পরিবর্তন (সবার ফোনে ফোর্স অটো-আপডেট সহ)
app.post('/api/developer/change-uid', authGuard, async (req, res) => {
  try {
    const oldUid = String(req.body.oldUid || '').trim();
    const newUid = String(req.body.newUid || '').trim();

    if (!oldUid || !newUid) {
      return res.status(400).json({ error: 'Both oldUid and newUid are required.' });
    }
    if (oldUid === newUid) {
      return res.status(400).json({ error: 'New User ID must be different from the current ID.' });
    }

    const existingTarget = await School.findOne({ uid: newUid });
    if (existingTarget) {
      return res.status(409).json({ error: 'This User ID already exists! Choose another ID.' });
    }

    const currentSchool = await School.findOne({ uid: oldUid });
    if (!currentSchool) {
      return res.status(404).json({ error: 'Account not found.' });
    }

    const updatedSchool = await School.findOneAndUpdate(
      { _id: currentSchool._id },
      { $set: { uid: newUid } },
      { new: true }
    );

    // ১. পুরো ডেটাবেসের সব কালেকশনে schoolId মাইগ্রেট
    const collections = await mongoose.connection.db.listCollections().toArray();
    for (const colInfo of collections) {
      const colName = colInfo.name;
      if (colName === 'School' || colName === 'uid_redirects' || colName.startsWith('system.')) continue;
      const col = mongoose.connection.db.collection(colName);
      await col.updateMany({ schoolId: oldUid }, { $set: { schoolId: newUid } });
      if (colName === 'developer_feedbacks') {
        await col.updateMany({ uid: oldUid }, { $set: { uid: newUid } });
        await col.updateMany({ senderId: oldUid }, { $set: { senderId: newUid } });
      }
      if (colName === 'active_rooms') {
        await col.updateMany({ hostId: oldUid }, { $set: { hostId: newUid } });
      }
    }

    // ২. অফলাইন ফোনের জন্য রিডাইরেক্ট ম্যাপ সেভ (একাধিকবার আইডি বদলালেও চেইন ঠিক থাকবে)
    const UidRedirect = getDynamicModel('uid_redirects');
    await UidRedirect.updateMany({ newUid: oldUid }, { $set: { newUid, updatedAt: Date.now() } });
    await UidRedirect.deleteMany({ oldUid: newUid });
    await UidRedirect.findOneAndUpdate(
      { oldUid },
      { $set: { oldUid, newUid, updatedAt: Date.now() } },
      { upsert: true }
    );

    // ৩. অনলাইন ইউজার ম্যাপ আপডেট
    for (const [sockId, info] of onlineUsers.entries()) {
      if (info.schoolId === oldUid) {
        info.schoolId = newUid;
        if (info.userId === oldUid) info.userId = newUid;
        onlineUsers.set(sockId, info);
      }
    }

    // ৪. চালু থাকা প্রতিটি ফোনে ফোর্স সিগন্যাল পাঠিয়ে নতুন রুমে শিফট করা
    io.to(oldUid).emit('uid_changed', { oldUid, newUid });
    io.to(oldUid).emit('data_updated', { type: 'uid_changed', oldUid, newUid });
    io.in(oldUid).socketsJoin(newUid);
    io.in(oldUid).socketsLeave(oldUid);
    io.in(`${oldUid}_admin`).socketsJoin(`${newUid}_admin`);
    io.in(`${oldUid}_admin`).socketsLeave(`${oldUid}_admin`);
    io.emit('data_updated', { type: 'school_data' });

    res.status(200).json({ success: true, oldUid, newUid, data: updatedSchool });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
// 🟢 মিসিং রাউট ফিক্স: ৭ দিন পর পুরো স্কুল ডিলিট করার API
app.delete('/api/users/:uid', authGuard, async (req, res) => {
  try {
    const uid = req.params.uid;
    await School.findOneAndDelete({ uid });
    await Student.deleteMany({ schoolId: uid });
    await Teacher.deleteMany({ schoolId: uid });
    const collections = [
      'staffs', 'expenses', 'pending_payments', 'pending_students',
      'attendance_requests', 'call_requests', 'homework', 'doubts',
      'settings', 'notices', 'notes', 'my_coupons', 'chats',
      'teacher_attendance_requests', 'personal_alerts', 'staged_imports',
    ];
    for (const col of collections) {
      await getDynamicModel(col).deleteMany({ schoolId: uid });
    }
    res.json({ success: true, message: 'School permanently deleted.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 🟢 9. MASTER LOGIN & REGISTER API (JWT সহ)
// ==========================================
app.post('/api/login', async (req, res) => {
  try {
    const { role, schoolId, userId, password } = req.body;

    if (role === 'admin') {
      const school = await School.findOne({ uid: userId });
      if (!school) return res.status(404).json({ error: 'Admin ID not found!' });
      if (password !== school.password) return res.status(400).json({ error: 'Invalid Password!' });

      await autoUnblockIfExpired(school);
      const nowMs = Date.now();
      school.lastOnline = nowMs;
      await School.updateOne({ _id: school._id }, { $set: { lastOnline: nowMs } });

      const token = jwt.sign({ role: 'admin', schoolId: school.uid, userId: school.uid }, JWT_SECRET, { expiresIn: '30d' });
      return res.json({ success: true, token, data: school });
    }

    if (role === 'student') {
      const allStudents = await Student.find({ schoolId });
      const student = allStudents.find((s) => {
        if (!s.name || !s.roll) return false;
        const namePart = s.name.length >= 3 ? s.name.substring(0, 3).toLowerCase() : s.name.toLowerCase();
        const generatedId = namePart + String(s.roll).toLowerCase();
        return generatedId === String(userId).toLowerCase() || String(s.roll) === String(userId);
      });

      if (!student) return res.status(404).json({ error: 'Student ID not found! Check Name and Roll.' });
      if (student.loginEnabled === false) return res.status(403).json({ error: 'Login disabled by Admin.' });
      if (password !== student.password) return res.status(400).json({ error: 'Invalid Password!' });

      const token = jwt.sign({ role: 'student', schoolId, userId: student.roll }, JWT_SECRET, { expiresIn: '30d' });
      return res.json({ success: true, token, data: student });
    }

    if (role === 'teacher') {
      const teacher = await Teacher.findOne({ schoolId, docId: userId });
      if (!teacher) return res.status(404).json({ error: 'Teacher not found!' });
      if (teacher.loginEnabled === false) return res.status(403).json({ error: 'Login disabled by Admin.' });
      if (password !== teacher.password) return res.status(400).json({ error: 'Invalid Password!' });

      const token = jwt.sign({ role: 'teacher', schoolId, userId: teacher.docId }, JWT_SECRET, { expiresIn: '30d' });
      return res.json({ success: true, token, data: teacher });
    }

    res.status(400).json({ error: 'Invalid Role!' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/register', async (req, res) => {
  try {
    const { uid, email, password, role, ...otherData } = req.body;
    const existingSchool = await School.findOne({ uid });
    if (existingSchool) {
      return res.status(400).json({ error: 'School already registered with this UID.' });
    }

    const newSchool = new School({
      uid,
      email,
      password,
      role: role || 'admin',
      ...otherData,
    });
    await newSchool.save();

    const token = jwt.sign({ role: 'admin', schoolId: uid, userId: uid }, JWT_SECRET, { expiresIn: '30d' });
    io.to(uid).emit('data_updated', { type: 'school_data' });
    return res.status(201).json({ success: true, token, data: newSchool });
  } catch (error) {
    console.error('Registration Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ==========================================
// 🟢 10. DATA EXPORT & IMPORT ROUTES (মিসিং ছিল—যুক্ত করা হলো)
// ==========================================
app.post('/api/export_data/stage', authGuard, async (req, res) => {
  try {
    const { sourceUid, sourceDob, code, targetUid } = req.body;
    const sourceSchool = await School.findOne({ uid: sourceUid });
    if (!sourceSchool) return res.status(404).send('Source User ID not found.');
    if (String(sourceSchool.dob || '').trim() !== String(sourceDob || '').trim()) {
      return res.status(403).send('Source Date of Birth did not match.');
    }

    const expList = Array.isArray(sourceSchool.export_history) ? sourceSchool.export_history : [];
    const matched = expList.find((e) => String(e.code) === String(code) && e.status === 'ACTIVE');
    if (!matched) return res.status(400).send('Invalid or inactive Export Code.');
    if (matched.expiresAt && Date.now() > matched.expiresAt) {
      return res.status(400).send('Export Code has expired (5 min limit).');
    }

    let stuFilter = { schoolId: sourceUid, isDeleted: { $ne: true } };
    if (matched.type === 'Only Students' && Array.isArray(matched.selectedRolls) && matched.selectedRolls.length > 0) {
      stuFilter.roll = { $in: matched.selectedRolls };
    }
    const stuDocs = await Student.find(stuFilter);
    const teaDocs = matched.type === 'All Details' ? await Teacher.find({ schoolId: sourceUid, isDeleted: { $ne: true } }) : [];
    const appSettings = matched.type === 'All Details'
      ? await getDynamicModel('settings').findOne({ schoolId: sourceUid, docId: 'app_data' })
      : null;

    const importId = `IMP_${Date.now()}`;
    const StagedModel = getDynamicModel('staged_imports');
    await StagedModel.create({
      schoolId: targetUid,
      docId: importId,
      importId,
      sourceUid,
      exportCode: code,
      type: matched.type,
      students: stuDocs.map((d) => d._doc),
      teachers: teaDocs.map((d) => d._doc),
      settings: appSettings ? appSettings._doc : null,
      timestamp: Date.now(),
    });

    const targetSchool = await School.findOne({ uid: targetUid });
    const impHistory = Array.isArray(targetSchool?.import_history) ? targetSchool.import_history : [];
    impHistory.unshift({
      importId,
      sourceUid,
      type: matched.type,
      status: 'PENDING_REVIEW',
      timestamp: Date.now(),
    });
    await School.findOneAndUpdate({ uid: targetUid }, { $set: { import_history: impHistory } });

    res.status(200).json({
      importId,
      type: matched.type,
      stuCount: stuDocs.length,
      teaCount: teaDocs.length,
    });
  } catch (err) {
    res.status(500).send(`Error: ${err.message}`);
  }
});

app.post('/api/users/:uid/commit_import', authGuard, async (req, res) => {
  try {
    const targetUid = req.params.uid;
    const { importId, sourceUid, students: incomingStudents = [], teachers: incomingTeachers = [], settings } = req.body;

    // 1. অটো-রোল অ্যাসাইন করে স্টুডেন্ট ইমপোর্ট এবং সেন্ডার থেকে ডিলিট
    const existingTargetStudents = await Student.find({ schoolId: targetUid });
    const classRollCounter = {};
    existingTargetStudents.forEach((s) => {
      const r = parseInt(s.roll, 10) || 0;
      if (!classRollCounter[s.className] || r > classRollCounter[s.className]) {
        classRollCounter[s.className] = r;
      }
    });

    for (const s of incomingStudents) {
      const cls = s.className || 'Class 1';
      classRollCounter[cls] = (classRollCounter[cls] || 0) + 1;
      const newRoll = String(classRollCounter[cls]);
      const oldRoll = s.roll;

      const copy = { ...s };
      delete copy._id;
      copy.schoolId = targetUid;
      copy.roll = newRoll;
      copy.docId = `student_${newRoll}`;

      await Student.findOneAndUpdate(
        { schoolId: targetUid, docId: copy.docId },
        { $set: copy },
        { upsert: true }
      );

      if (sourceUid && oldRoll) {
        await Student.findOneAndDelete({ schoolId: sourceUid, docId: `student_${oldRoll}` });
      }
    }

    // 2. টিচার ইমপোর্ট
    for (const t of incomingTeachers) {
      const copy = { ...t };
      delete copy._id;
      const tDocId = copy.docId || copy.id || `TCH${Date.now()}`;
      copy.schoolId = targetUid;
      copy.docId = tDocId;
      await Teacher.findOneAndUpdate(
        { schoolId: targetUid, docId: tDocId },
        { $set: copy },
        { upsert: true }
      );
    }

    // 3. সেটিংস ইমপোর্ট (যদি থাকে)
    if (settings) {
      const copySet = { ...settings };
      delete copySet._id;
      copySet.schoolId = targetUid;
      copySet.docId = 'app_data';
      await getDynamicModel('settings').findOneAndUpdate(
        { schoolId: targetUid, docId: 'app_data' },
        { $set: copySet },
        { upsert: true }
      );
    }

    if (importId) {
      await getDynamicModel('staged_imports').findOneAndDelete({ schoolId: targetUid, docId: importId });
    }

    io.to(targetUid).emit('data_updated', { type: 'import_completed' });
    res.status(200).json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 🟢 11. TEACHER PERSONAL ALERTS (মিসিং ৫-সেগমেন্ট রাউট ফিক্স)
// ==========================================
app.get('/api/users/:uid/teachers/:teacherId/personal_alerts', authGuard, async (req, res) => {
  try {
    const Model = getDynamicModel('personal_alerts');
    const alerts = await Model.find({ schoolId: req.params.uid, teacherId: req.params.teacherId });
    res.json(alerts.map((a) => ({ id: a._id.toString(), ...a._doc })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users/:uid/teachers/:teacherId/personal_alerts', authGuard, async (req, res) => {
  try {
    const Model = getDynamicModel('personal_alerts');
    const doc = new Model({
      ...req.body,
      schoolId: req.params.uid,
      teacherId: req.params.teacherId,
      timestamp: req.body.timestamp || Date.now(),
    });
    await doc.save();
    io.to(req.params.teacherId).emit('personal_alert', doc);
    res.status(201).json({ success: true, id: doc._id.toString() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 🟢 12. WIPE SESSION DATA & SUBSCRIPTION HISTORY (Dynamic route-এর আগে রাখতে হবে!)
// ==========================================
app.delete('/api/users/:uid/wipe_session_data', authGuard, async (req, res) => {
  try {
    const uid = req.params.uid;
    const clearLedger = req.query.clearLedger === 'true';

    console.log(`🧹 Wiping Session Data for School UID: ${uid} | Clear Ledger: ${clearLedger}`);

    await Student.deleteMany({ schoolId: uid });
    await Teacher.updateMany({ schoolId: uid }, { $set: { attendance: {}, paymentHistory: [] } });
    await getDynamicModel('staffs').updateMany({ schoolId: uid }, { $set: { attendance: {}, paymentHistory: [] } });

    if (clearLedger) {
      await getDynamicModel('expenses').deleteMany({ schoolId: uid });
    }

    const toClear = ['pending_payments', 'pending_students', 'attendance_requests', 'call_requests', 'doubts', 'chats'];
    for (const col of toClear) {
      await getDynamicModel(col).deleteMany({ schoolId: uid });
    }

    io.to(uid).emit('data_updated', { type: 'session_wiped' });
    res.json({ success: true, message: 'Session data wiped successfully for New Year Setup.' });
  } catch (err) {
    console.error('❌ Wipe Session Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users/:uid/subscription_payment', authGuard, async (req, res) => {
  try {
    const uid = String(req.params.uid || '').trim();
    const Model = getDynamicModel('subscription_payments');
    const newPayment = new Model({
      ...req.body,
      schoolId: uid,
      timestamp: Date.now(),
      dateString: new Date().toISOString(),
    });
    await newPayment.save();

    // পেমেন্ট সফল হলে ব্যবহৃত কুপনটি শুধু এই স্কুলের জন্য Used মার্ক করা
    const rawStatus = String(req.body?.status ?? 'success').toLowerCase().trim();
    const isFailedOrPending =
      rawStatus.includes('fail') ||
      rawStatus.includes('cancel') ||
      rawStatus.includes('reject') ||
      rawStatus.includes('error') ||
      rawStatus.includes('pend');
    const usedCode = String(
      req.body?.couponUsed || req.body?.appliedCoupon || req.body?.couponCode || req.body?.coupon || ''
    ).trim().toUpperCase();

    if (!isFailedOrPending && usedCode) {
      const CouponModel = getDynamicModel('my_coupons');
      await CouponModel.findOneAndUpdate(
        { schoolId: uid, $or: [{ code: usedCode }, { docId: usedCode }] },
        {
          $set: {
            schoolId: uid,
            docId: usedCode,
            code: usedCode,
            isUsed: true,
            usedAt: Date.now(),
          },
        },
        { upsert: true, new: true }
      );
      io.to(uid).emit('data_updated', { type: 'my_coupons' });
    }

    io.to(uid).emit('data_updated', { type: 'subscription_payments' });
    res.status(201).json({ success: true, id: newPayment._id.toString(), message: 'Subscription payment recorded.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/users/:uid/subscription_payment', authGuard, async (req, res) => {
  try {
    const Model = getDynamicModel('subscription_payments');
    const data = await Model.find({ schoolId: req.params.uid, ...req.query }).sort({ timestamp: -1 });
    res.json(data.map((d) => ({ id: d.docId || d._id.toString(), ...d._doc })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 🎁 "Only For You" পপআপ ও কুপন হাবের জন্য সব অব্যবহৃত কুপন (Personal + Global + Unlocked Loyalty)
app.get('/api/users/:uid/available-coupons', authGuard, async (req, res) => {
  try {
    const uid = String(req.params.uid || '').trim();
    if (!uid) return res.status(200).json({ coupons: [], lockedMilestones: [], totalCount: 0, newCount: 0 });

    const [myCoupons, globalSettings, school] = await Promise.all([
      getDynamicModel('my_coupons').find({ schoolId: uid }).lean(),
      DeveloperSettings.findOne({ docId: 'global' }).lean(),
      School.findOne({ uid }).lean(),
    ]);

    const now = Date.now();
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
    const toMs = (val) => {
      if (val == null || val === '') return 0;
      if (typeof val === 'number') return val;
      const num = Number(val);
      if (!Number.isNaN(num) && num > 0) return num;
      const parsed = Date.parse(String(val));
      return Number.isNaN(parsed) ? 0 : parsed;
    };

    const usedCodes = new Set();
    for (const c of myCoupons) {
      if (c && c.isUsed === true) {
        const usedKey = String(c.code || c.docId || '').trim().toUpperCase();
        if (usedKey) usedCodes.add(usedKey);
      }
    }

    const userActiveDays = Number(school?.activeOnlineDays || 0) || 0;
    const seenCodes = new Set();
    const coupons = [];
    const lockedMilestones = [];

    const pushCoupon = ({ code, discount, targetPlan, expiresAt, generatedAt, source, title, isFlat }) => {
      const cleanCode = String(code || '').trim().toUpperCase();
      if (!cleanCode || usedCodes.has(cleanCode) || seenCodes.has(cleanCode)) return;

      const expMs = toMs(expiresAt);
      if (expMs > 0 && expMs <= now) return;

      const genMs = toMs(generatedAt);
      const isNew = genMs > 0 && (now - genMs) <= sevenDaysMs;

      seenCodes.add(cleanCode);
      coupons.push({
        code: cleanCode,
        discount: Number(discount) || 0,
        isFlat: Boolean(isFlat),
        targetPlan: String(targetPlan || 'All Plans'),
        expiresAt: expMs > 0 ? expMs : null,
        generatedAt: genMs > 0 ? genMs : null,
        isNew,
        source, // 'personal' | 'global' | 'loyalty'
        title: String(title || ''),
      });
    };

    // ১. নির্দিষ্ট অ্যাডমিনের পার্সোনাল / ডেভেলপার গিফট কুপন
    for (const c of myCoupons) {
      if (!c || c.isUsed === true || !c.code) continue;
      const upper = String(c.code).trim().toUpperCase();
      const isFlat = upper.startsWith('BR') || upper.startsWith('R') || c.discountType === 'flat';
      pushCoupon({
        code: upper,
        discount: c.discount,
        targetPlan: c.targetPlan,
        expiresAt: c.expiresAt,
        generatedAt: c.generatedAt || c.createdAt,
        source: c.role === 'developer_gift' ? 'personal' : 'personal',
        title: c.title || (c.role === 'developer_gift' ? 'Exclusive Gift For You' : 'Personal Coupon'),
        isFlat,
      });
    }

    // ২. নরমাল গ্লোবাল কুপন (যদি আগে ব্যবহার না করে থাকে)
    if (globalSettings && Array.isArray(globalSettings.globalCoupons)) {
      for (const gc of globalSettings.globalCoupons) {
        if (!gc || gc.isActive === false || !gc.code) continue;
        pushCoupon({
          code: gc.code,
          discount: gc.discount,
          targetPlan: gc.targetPlan,
          expiresAt: gc.expiresAt,
          generatedAt: gc.generatedAt || gc.createdAt,
          source: 'global',
          title: gc.title || `${gc.discount || 0}% Mega Offer`,
          isFlat: false,
        });
      }
    }

    // ৩. লয়্যালটি / মাইলস্টোন কুপন (যতগুলো আনলক হয়েছে ও ব্যবহার হয়নি)
    if (globalSettings && Array.isArray(globalSettings.milestoneCoupons)) {
      for (const mc of globalSettings.milestoneCoupons) {
        if (!mc || mc.isActive === false || !mc.code) continue;
        const cleanCode = String(mc.code).trim().toUpperCase();
        if (usedCodes.has(cleanCode)) continue;

        const reqDays = Number(mc.requiredDays || 0) || 0;
        if (userActiveDays >= reqDays) {
          pushCoupon({
            code: cleanCode,
            discount: mc.discount,
            targetPlan: mc.targetPlan,
            expiresAt: mc.expiresAt,
            generatedAt: mc.generatedAt || mc.createdAt,
            source: 'loyalty',
            title: `Loyalty Reward (${reqDays} Days)`,
            isFlat: false,
          });
        } else {
          lockedMilestones.push({
            code: cleanCode,
            discount: Number(mc.discount) || 0,
            targetPlan: String(mc.targetPlan || 'All Plans'),
            requiredDays: reqDays,
            daysLeft: Math.max(1, reqDays - userActiveDays),
          });
        }
      }
    }

    // নতুন কুপনগুলো সবার ওপরে, তারপর পার্সোনাল, তারপর সবচেয়ে বড় ডিসকাউন্ট
    coupons.sort((a, b) => {
      if (a.isNew !== b.isNew) return a.isNew ? -1 : 1;
      const gDiff = (b.generatedAt || 0) - (a.generatedAt || 0);
      if (a.isNew && b.isNew && gDiff !== 0) return gDiff;
      if (a.source === 'personal' && b.source !== 'personal') return -1;
      if (b.source === 'personal' && a.source !== 'personal') return 1;
      return (b.discount || 0) - (a.discount || 0);
    });

    const newCount = coupons.filter((c) => c.isNew).length;

    res.status(200).json({
      coupons,
      lockedMilestones,
      totalCount: coupons.length,
      newCount,
      userActiveDays,
      serverTime: now,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 🟢 13. Dynamic Firebase-like Routing Engine
// ==========================================
app.get('/api/users/:uid/:collectionName', authGuard, async (req, res) => {
  try {
    const Model = getDynamicModel(req.params.collectionName);
    const { minTimestamp, ...restQuery } = req.query;
    const filter = { schoolId: req.params.uid, ...restQuery };

    if (minTimestamp) {
      filter.timestamp = { $gte: Number(minTimestamp) };
    }

    const data = await Model.find(filter);
    const formattedData = data.map((d) => ({ id: d.docId || d._id.toString(), ...d._doc }));
    res.json(formattedData);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users/:uid/:collectionName', authGuard, async (req, res) => {
  try {
    const Model = getDynamicModel(req.params.collectionName);
    let dataToSave = { ...req.body, schoolId: req.params.uid };

    const newDoc = new Model(dataToSave);
    await newDoc.save();

    if (req.params.collectionName === 'call_requests' && dataToSave.status === 'Called Now') {
      io.to(String(dataToSave.targetId)).emit('incoming_call', { ...dataToSave, id: newDoc._id.toString() });
    }

    io.to(req.params.uid).emit('data_updated', { type: req.params.collectionName });

    if (req.params.collectionName === 'homework') {
      let topicClass = req.body.className ? req.body.className.replace(/\s+/g, '_') : 'all';
      sendPushNotification(`class_${topicClass}`, 'New Homework Assigned 📚', `Homework assigned for ${req.body.subject || 'your class'}. Check the app!`, 'homework', true);
    }
    if (req.params.collectionName === 'doubts') {
      let target = req.body.targetTeacherId || req.body.studentRoll;
      if (target) sendPushNotification(target, 'New Query/Doubt Received ❓', 'You have received a new message regarding a doubt.', 'doubt');
    }
    if (['pending_students', 'pending_payments', 'teacher_attendance_requests'].includes(req.params.collectionName)) {
      sendPushNotification(req.params.uid, 'New Request Received 🔔', 'A teacher has submitted a new request for approval.', 'admin_request');
    }

    res.status(201).json({ success: true, id: newDoc._id.toString() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.route('/api/users/:uid/:collectionName/:docId')
  .get(authGuard, async (req, res) => {
    try {
      const Model = getDynamicModel(req.params.collectionName);
      let query = isValidObjectId(req.params.docId)
        ? { _id: req.params.docId }
        : { schoolId: req.params.uid, docId: req.params.docId };

      if (req.params.collectionName === 'my_coupons' && !isValidObjectId(req.params.docId)) {
        query = { schoolId: req.params.uid, $or: [{ docId: req.params.docId }, { code: req.params.docId }] };
      }

      const data = await Model.findOne(query);
      if (data) {
        res.json({ id: data.docId || data._id.toString(), ...data._doc });
      } else {
        res.status(404).json({ error: 'Not Found' });
      }
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  })
  .put(authGuard, async (req, res) => {
    try {
      const Model = getDynamicModel(req.params.collectionName);
      let updateData = { ...req.body, schoolId: req.params.uid, docId: req.params.docId };
      let query = isValidObjectId(req.params.docId)
        ? { _id: req.params.docId }
        : { schoolId: req.params.uid, docId: req.params.docId };

      if (req.params.collectionName === 'my_coupons') {
        const cleanCode = String(req.body.code || req.params.docId || '').trim().toUpperCase();
        query = { schoolId: req.params.uid, $or: [{ code: cleanCode }, { docId: cleanCode }] };
        updateData.code = cleanCode;
        updateData.docId = cleanCode;
      }

      const updated = await Model.findOneAndUpdate(query, { $set: updateData }, { new: true, upsert: true });
      io.to(req.params.uid).emit('data_updated', { type: req.params.collectionName });

      if (req.params.collectionName === 'my_coupons' && req.body.code && req.body.isUsed !== true) {
        sendPushNotification(req.params.uid, 'Coupon Unlocked! 🎉', `You've successfully unlocked a ${req.body.discount}% discount coupon. Check your rewards!`, 'coupon_unlocked');
      }

      res.json(updated);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  })
  .patch(authGuard, async (req, res) => {
    try {
      const Model = getDynamicModel(req.params.collectionName);
      let updateQuery = { $set: {} };
      let unsetQuery = { $unset: {} };

      let query = isValidObjectId(req.params.docId)
        ? { _id: req.params.docId }
        : { schoolId: req.params.uid, docId: req.params.docId };

      if (req.params.collectionName === 'my_coupons' && !isValidObjectId(req.params.docId)) {
        const cleanCode = String(req.body.code || req.params.docId || '').trim().toUpperCase();
        query = { schoolId: req.params.uid, $or: [{ docId: cleanCode }, { code: cleanCode }] };
        updateQuery.$set.schoolId = req.params.uid;
        updateQuery.$set.docId = cleanCode;
        updateQuery.$set.code = cleanCode;
      }
      let existingDoc = await Model.findOne(query);

      if (req.params.collectionName === 'call_requests') {
        if (req.body.status === 'Rejected') {
          if (existingDoc) {
            await Model.findOneAndDelete(query);
            let caller = existingDoc.callerId || existingDoc.studentId;
            if (caller) io.to(String(caller)).emit('call_ended', { docId: req.params.docId });
            if (existingDoc.targetId) io.to(String(existingDoc.targetId)).emit('call_ended', { docId: req.params.docId });
          }
          return res.json({ success: true, message: 'Rejected and History Deleted' });
        } else if (req.body.status === 'Ended' || req.body.status === 'Missed') {
          if (existingDoc) {
            let caller = existingDoc.callerId || existingDoc.studentId;
            if (caller) io.to(String(caller)).emit('call_ended', { docId: req.params.docId });
            if (existingDoc.targetId) io.to(String(existingDoc.targetId)).emit('call_ended', { docId: req.params.docId });
          }
        } else if (req.body.status === 'Accepted' || req.body.status === 'In Call') {
          if (existingDoc) {
            let caller = existingDoc.callerId || existingDoc.studentId;
            if (caller) io.to(String(caller)).emit('call_answered', { docId: req.params.docId });
          }
        }
      }

      for (let key in req.body) {
        if (req.body[key] === null) unsetQuery.$unset[key] = '';
        else updateQuery.$set[key] = req.body[key];
      }

      let finalUpdate = {};
      if (Object.keys(updateQuery.$set).length > 0) finalUpdate = { ...finalUpdate, ...updateQuery };
      if (Object.keys(unsetQuery.$unset).length > 0) finalUpdate = { ...finalUpdate, ...unsetQuery };

      const updated = await Model.findOneAndUpdate(query, finalUpdate, { new: true, upsert: true });
      io.to(req.params.uid).emit('data_updated', { type: req.params.collectionName });

      if (req.params.collectionName === 'settings' && req.params.docId === 'holiday_calendar') {
        const dateKeys = Object.keys(req.body);
        if (dateKeys.length > 0 && req.body[dateKeys[0]] !== null) {
          sendPushNotification('all_users', 'Holiday Declared 🏖️', `A new holiday has been declared on ${dateKeys[0]}.`, 'holiday', true);
        }
      }
      if (req.body.status === 'Approved' || req.body.status === 'Approved ✅') {
        if (req.body.teacherId) sendPushNotification(req.body.teacherId, 'Request Approved ✅', 'Your request has been approved by the Admin.', 'approval');
        if (req.body.studentRoll) sendPushNotification(req.body.studentRoll, 'Update Successful 🎉', 'Your profile/fees have been updated successfully.', 'student_update');
      }
      if (req.body.status === 'Rejected' || req.body.status === 'Rejected ❌') {
        if (req.body.teacherId) sendPushNotification(req.body.teacherId, 'Request Rejected ❌', 'Your request was declined by the Admin.', 'rejection');
      }
      if (req.params.collectionName === 'call_requests' && req.body.status === 'Scheduled') {
        if (updated && updated.studentId) sendPushNotification(updated.studentId, 'Call Scheduled ⏰', `Your call request has been scheduled for ${req.body.scheduledTime}.`, 'call_update');
      }
      if (req.params.collectionName === 'students' && req.body.attendance) {
        let roll = req.params.docId.replace('student_', '');
        sendPushNotification(roll, 'Attendance Update 📅', 'Your attendance has been updated. Please check your dashboard.', 'attendance');
      }
      if (req.params.collectionName === 'students' && req.body.feeHistory) {
        let roll = req.params.docId.replace('student_', '');
        sendPushNotification(roll, 'Payment Received 💰', 'Your fee payment has been successfully recorded. Thank you!', 'fees');
      }

      res.json(updated || {});
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  })
  .delete(authGuard, async (req, res) => {
    try {
      // 🟢 ফিক্স: Flutter থেকে DELETE .../homework/subject?className=...&subject=... কল হয়
      if (req.params.collectionName === 'homework' && req.params.docId === 'subject' && req.query.subject && req.query.className) {
        const Model = getDynamicModel('homework');
        await Model.deleteMany({ schoolId: req.params.uid, className: req.query.className, subject: req.query.subject });
        io.to(req.params.uid).emit('data_updated', { type: 'homework' });
        return res.json({ success: true, message: 'Subject Homeworks Deleted Successfully' });
      }

      const Model = getDynamicModel(req.params.collectionName);
      let query = isValidObjectId(req.params.docId)
        ? { _id: req.params.docId }
        : { schoolId: req.params.uid, docId: req.params.docId };

      if (req.params.collectionName === 'my_coupons' && !isValidObjectId(req.params.docId)) {
        query = { schoolId: req.params.uid, $or: [{ docId: req.params.docId }, { code: req.params.docId }] };
      }

      const deletedDoc = await Model.findOneAndDelete(query);

      if (deletedDoc) {
        if (req.params.collectionName === 'students') {
          let roll = deletedDoc.roll || String(deletedDoc.docId || '').replace('student_', '');
          await getDynamicModel('doubts').deleteMany({ studentRoll: roll, schoolId: req.params.uid });
          await getDynamicModel('pending_payments').deleteMany({ studentRoll: roll, schoolId: req.params.uid });
          await getDynamicModel('call_requests').deleteMany({ $or: [{ studentId: roll }, { targetId: roll }, { callerId: roll }], schoolId: req.params.uid });
          await getDynamicModel('pending_students').deleteMany({ 'studentData.roll': roll, schoolId: req.params.uid });
        } else if (req.params.collectionName === 'teachers') {
          let tId = deletedDoc.docId || deletedDoc.id || deletedDoc._id.toString();
          await getDynamicModel('doubts').deleteMany({ targetTeacherId: tId, schoolId: req.params.uid });
          await getDynamicModel('pending_payments').deleteMany({ teacherId: tId, schoolId: req.params.uid });
          await getDynamicModel('call_requests').deleteMany({ $or: [{ targetId: tId }, { callerId: tId }, { teacherId: tId }], schoolId: req.params.uid });
          await getDynamicModel('teacher_attendance_requests').deleteMany({ teacherId: tId, schoolId: req.params.uid });
        }
      }

      io.to(req.params.uid).emit('data_updated', { type: req.params.collectionName });
      res.json({ success: true, message: 'Deleted Successfully and Database Cleaned!' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

app.delete('/api/users/:uid/:collectionName', authGuard, async (req, res) => {
  try {
    const Model = getDynamicModel(req.params.collectionName);
    const filter = { schoolId: req.params.uid, ...req.query };
    await Model.deleteMany(filter);
    io.to(req.params.uid).emit('data_updated', { type: req.params.collectionName });
    res.json({ success: true, message: 'Bulk Delete Successful!' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 🟢 14. Active Rooms (Live Exam, WebRTC & Arena)
// ==========================================
const ActiveRoom = getDynamicModel('active_rooms');

async function emitArenaRoomUpdate(roomId) {
  try {
    const room = await ActiveRoom.findOne({ docId: roomId });
    const players = await getDynamicModel(`room_${roomId}_players`).find({});
    io.to(String(roomId)).emit('roomUpdate', {
      ...(room ? room._doc : {}),
      players: players.map((p) => ({ id: p.docId || p._id.toString(), ...p._doc })),
    });
  } catch (e) {}
}

app.post('/api/active_rooms', authGuard, async (req, res) => {
  try {
    const newRoom = new ActiveRoom({ ...req.body, docId: req.body.roomId });
    await newRoom.save();
    io.emit('room_updated', newRoom.docId);

    if (req.body.status === 'setup' && req.body.className) {
      let topicClass = req.body.className.replace(/\s+/g, '_');
      sendPushNotification(`class_${topicClass}`, 'New Live Exam Scheduled 📝', `An exam room (${req.body.roomId}) has been created for your class. Be prepared!`, 'exam', true);
    }

    res.status(201).json({ success: true, id: newRoom.docId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/active_rooms', authGuard, async (req, res) => {
  try {
    const rooms = await ActiveRoom.find(req.query);
    res.json(rooms.map((r) => ({ id: r.docId, ...r._doc })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/active_rooms/:roomId', authGuard, async (req, res) => {
  try {
    const room = await ActiveRoom.findOne({ docId: req.params.roomId });
    if (room) res.json(room);
    else res.status(404).json({ error: 'Room not found' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/active_rooms/:roomId', authGuard, async (req, res) => {
  try {
    const updated = await ActiveRoom.findOneAndUpdate(
      { docId: req.params.roomId },
      { $set: { ...req.body, docId: req.params.roomId } },
      { new: true, upsert: true }
    );
    io.emit('room_updated', req.params.roomId);
    emitArenaRoomUpdate(req.params.roomId);
    res.json(updated || {});
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/active_rooms/:roomId', authGuard, async (req, res) => {
  try {
    const updated = await ActiveRoom.findOneAndUpdate(
      { docId: req.params.roomId },
      { $set: req.body },
      { new: true, upsert: true }
    );
    io.emit('room_updated', req.params.roomId);
    emitArenaRoomUpdate(req.params.roomId);
    res.json(updated || {});
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/active_rooms/:roomId', authGuard, async (req, res) => {
  try {
    await ActiveRoom.findOneAndDelete({ docId: req.params.roomId });
    io.emit('room_updated', req.params.roomId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/active_rooms/:roomId/:subCollection', authGuard, async (req, res) => {
  try {
    const Model = getDynamicModel(`room_${req.params.roomId}_${req.params.subCollection}`);
    const data = await Model.find(req.query);
    res.json(data.map((d) => ({ id: d.docId || d._id.toString(), ...d._doc })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/active_rooms/:roomId/:subCollection/:subDocId', authGuard, async (req, res) => {
  try {
    const Model = getDynamicModel(`room_${req.params.roomId}_${req.params.subCollection}`);
    const data = await Model.findOne({ docId: req.params.subDocId });
    if (data) res.json(data);
    else res.status(404).json({ error: 'Not found' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/active_rooms/:roomId/:subCollection', authGuard, async (req, res) => {
  try {
    const Model = getDynamicModel(`room_${req.params.roomId}_${req.params.subCollection}`);
    const docKey = req.body.id || req.body.roomId || new mongoose.Types.ObjectId().toString();
    const newDoc = await Model.findOneAndUpdate(
      { docId: docKey },
      { $set: { ...req.body, docId: docKey } },
      { new: true, upsert: true }
    );
    io.emit('room_sub_updated', req.params.roomId);
    if (req.params.subCollection === 'players') emitArenaRoomUpdate(req.params.roomId);

    if (req.params.subCollection === 'chat') {
      sendPushNotification(`room_${req.params.roomId}`, `New Message from ${req.body.senderName || 'Participant'} 💬`, req.body.message || 'New message received in the room.', 'chat', true);
    }

    res.status(201).json({ success: true, id: newDoc.docId || newDoc._id.toString() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/active_rooms/:roomId/:subCollection/:subDocId', authGuard, async (req, res) => {
  try {
    const Model = getDynamicModel(`room_${req.params.roomId}_${req.params.subCollection}`);
    const updated = await Model.findOneAndUpdate(
      { docId: req.params.subDocId },
      { $set: { ...req.body, docId: req.params.subDocId } },
      { new: true, upsert: true }
    );
    io.emit('room_sub_updated', req.params.roomId);
    if (req.params.subCollection === 'players') emitArenaRoomUpdate(req.params.roomId);
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/active_rooms/:roomId/:subCollection/:subDocId', authGuard, async (req, res) => {
  try {
    const Model = getDynamicModel(`room_${req.params.roomId}_${req.params.subCollection}`);
    const updated = await Model.findOneAndUpdate(
      { docId: req.params.subDocId },
      { $set: req.body },
      { new: true, upsert: true }
    );
    io.emit('room_sub_updated', req.params.roomId);
    if (req.params.subCollection === 'players') emitArenaRoomUpdate(req.params.roomId);
    res.json(updated || {});
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/active_rooms/:roomId/:subCollection/:subDocId', authGuard, async (req, res) => {
  try {
    const Model = getDynamicModel(`room_${req.params.roomId}_${req.params.subCollection}`);
    await Model.findOneAndDelete({ docId: req.params.subDocId });
    io.emit('room_sub_updated', req.params.roomId);
    if (req.params.subCollection === 'players') emitArenaRoomUpdate(req.params.roomId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 🟢 15. Global Developer Feedbacks
// ==========================================
const Feedback = getDynamicModel('developer_feedbacks');
app.get('/api/developer_feedbacks', authGuard, async (req, res) => {
  try {
    const feedbacks = await Feedback.find(req.query);
    res.json(feedbacks.map((f) => ({ id: f._id.toString(), ...f._doc })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/developer_feedbacks', authGuard, async (req, res) => {
  try {
    const f = new Feedback(req.body);
    await f.save();
    res.json({ id: f._id.toString() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/developer_feedbacks/:id', authGuard, async (req, res) => {
  try {
    const updated = await Feedback.findByIdAndUpdate(req.params.id, { $set: req.body }, { new: true });
    if (updated && req.body.status === 'Approved') {
      sendPushNotification(updated.senderId, 'Feedback Accepted! 🎉', 'Your valuable feedback has been approved by the Developer.', 'feedback');
    } else if (updated && req.body.status === 'Rejected') {
      sendPushNotification(updated.senderId, 'Feedback Update', 'Your suggestion was reviewed but could not be implemented right now.', 'feedback');
    }
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/developer_feedbacks/:id', authGuard, async (req, res) => {
  try {
    await Feedback.findByIdAndDelete(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 🟢 16. CRON JOB: CLEANUP (প্রতি ঘণ্টায়)
// ==========================================
setInterval(async () => {
  try {
    const now = Date.now();

    // ৪৮ ঘণ্টার পুরনো লাইভ চ্যাট ডিলিট
    const fortyEightHoursAgo = now - 48 * 60 * 60 * 1000;
    await getDynamicModel('chats').deleteMany({ timestamp: { $lte: fortyEightHoursAgo } });

    // ৭ দিন পেরিয়ে যাওয়া Pending Deletion স্কুল ডিলিট
    const schoolsToDelete = await School.find({
      status: 'pending_deletion',
      scheduledDeletionTime: { $lte: now },
    });

    for (let school of schoolsToDelete) {
      let uid = school.uid;
      await School.findOneAndDelete({ uid });
      await Student.deleteMany({ schoolId: uid });
      await Teacher.deleteMany({ schoolId: uid });
      const cols = ['staffs', 'expenses', 'pending_payments', 'pending_students', 'attendance_requests', 'call_requests', 'homework', 'doubts'];
      for (const c of cols) await getDynamicModel(c).deleteMany({ schoolId: uid });
      console.log(`✅ Completely erased all data for ${uid}.`);
    }

    // Recycle Bin (৭ দিন পেরোনো স্টুডেন্ট/টিচার/স্টাফ ডিলিট)
    const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;
    for (let collection of ['students', 'teachers', 'staffs']) {
      const Model = getDynamicModel(collection);
      const expiredDocs = await Model.find({ isDeleted: true });

      for (let doc of expiredDocs) {
        if (doc.deletedAt && new Date(doc.deletedAt).getTime() <= sevenDaysAgo) {
          await Model.findByIdAndDelete(doc._id);
          if (collection === 'students') {
            let roll = doc.roll || String(doc.docId || '').replace('student_', '');
            await getDynamicModel('doubts').deleteMany({ studentRoll: roll, schoolId: doc.schoolId });
            await getDynamicModel('pending_payments').deleteMany({ studentRoll: roll, schoolId: doc.schoolId });
            await getDynamicModel('call_requests').deleteMany({ $or: [{ studentId: roll }, { targetId: roll }, { callerId: roll }], schoolId: doc.schoolId });
            await getDynamicModel('pending_students').deleteMany({ 'studentData.roll': roll, schoolId: doc.schoolId });
          } else if (collection === 'teachers') {
            let tId = doc.docId || doc.id;
            await getDynamicModel('doubts').deleteMany({ targetTeacherId: tId, schoolId: doc.schoolId });
            await getDynamicModel('pending_payments').deleteMany({ teacherId: tId, schoolId: doc.schoolId });
            await getDynamicModel('call_requests').deleteMany({ $or: [{ targetId: tId }, { callerId: tId }, { teacherId: tId }], schoolId: doc.schoolId });
            await getDynamicModel('teacher_attendance_requests').deleteMany({ teacherId: tId, schoolId: doc.schoolId });
          }
        }
      }
    }
  } catch (error) {
    console.error('❌ Cron Job Error:', error.message);
  }
}, 60 * 60 * 1000);

// ==========================================
// 🟢 17. AUTOMATIC NOTIFICATIONS (প্রতি ২৪ ঘণ্টায়)
// ==========================================
setInterval(async () => {
  try {
    const now = Date.now();
    const threeDaysMs = 3 * 24 * 60 * 60 * 1000;

    const schools = await School.find({ role: 'admin' });
    for (let school of schools) {
      if (school.end_date) {
        let timeLeft = new Date(school.end_date).getTime() - now;
        if (timeLeft > threeDaysMs - 86400000 && timeLeft <= threeDaysMs) {
          sendPushNotification(school.uid, 'Subscription Expiring Soon ⚠️', 'Your plan will expire in 3 days. Please renew to keep using all features smoothly.', 'subscription');
        }
      }
    }

    if (new Date().getDay() === 0) {
      const studentsList = await Student.find({});
      for (let s of studentsList) {
        if (s.dueAmount && s.dueAmount > 0) {
          let rollTopic = s.roll || (s.docId ? String(s.docId).replace('student_', '') : null);
          if (rollTopic) {
            sendPushNotification(rollTopic, 'Fee Due Reminder 💳', `Dear ${s.name || 'Student'}, you have a pending fee of ₹${s.dueAmount}. Please clear your dues at the earliest.`, 'fees');
          }
        }
      }
    }
  } catch (error) {
    console.error('Auto Notification Error:', error.message);
  }
}, 24 * 60 * 60 * 1000);

// ==========================================
// 🟢 Server Start
// ==========================================
const PORT = process.env.PORT || 10000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Master Backend Server is running on Port: ${PORT}`);
});