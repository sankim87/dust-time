const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = process.env.PORT || 3000;
const ROOT_DIR = __dirname;
const DATA_DIR = path.join(ROOT_DIR, 'data');
const DATA_FILE = path.join(DATA_DIR, 'leaderboard.json');

const firebaseProjectId = process.env.FIREBASE_PROJECT_ID;
const firebaseClientEmail = process.env.FIREBASE_CLIENT_EMAIL;
const firebasePrivateKey = process.env.FIREBASE_PRIVATE_KEY;
let firestore = null;

function initFirebase() {
  if (firestore) return firestore;

  if (firebaseProjectId && firebaseClientEmail && firebasePrivateKey) {
    const admin = require('firebase-admin');
    const credentials = {
      projectId: firebaseProjectId,
      clientEmail: firebaseClientEmail,
      privateKey: firebasePrivateKey.replace(/\\n/g, '\n')
    };

    if (!admin.apps.length) {
      admin.initializeApp({ credential: admin.credential.cert(credentials) });
    }

    firestore = admin.firestore();
    console.log('Using Firebase Firestore storage for leaderboard.');
  }
  return firestore;
}

const nameKey = (name) => name.trim().normalize('NFC').toLowerCase();
const submittedTime = (time) => typeof time?.toMillis === 'function' ? time.toMillis() : Date.parse(time);

function sortAndTrim(entries) {
  return entries.slice().sort((a, b) =>
    b.score - a.score || submittedTime(a.submittedAt) - submittedTime(b.submittedAt)
  ).slice(0, 5);
}

function upsertEntry(entries, entry) {
  const key = nameKey(entry.name);
  const same = (row) => nameKey(row.name) === key;
  // A retry or a worse result must not replace the earlier personal best.
  if (entries.some((row) => same(row) && row.score >= entry.score)) return entries;
  return sortAndTrim([...entries.filter((row) => !same(row)), entry]);
}

function readLocal() {
  if (!fs.existsSync(DATA_FILE)) return [];
  const rows = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  if (!Array.isArray(rows) || rows.some((row) => typeof row?.name !== 'string' ||
      !Number.isFinite(row.score) || !Number.isFinite(submittedTime(row.submittedAt)))) {
    throw new Error('Invalid leaderboard file');
  }
  return sortAndTrim(rows);
}

function topFive(db) {
  return db.collection('leaderboard').orderBy('score', 'desc').orderBy('submittedAt', 'asc').limit(5);
}

function readRows(snapshot) {
  return snapshot.docs.map((doc) => {
    const { name, score, submittedAt } = doc.data();
    return { name, score, submittedAt };
  });
}

async function loadLeaderboard() {
  const db = initFirebase();
  return db ? readRows(await topFive(db).get()) : readLocal();
}

async function recordScore(entry, db = initFirebase()) {
  if (db) {
    return db.runTransaction(async (tx) => {
      const snapshot = await tx.get(topFive(db));
      const rows = readRows(snapshot);
      const next = upsertEntry(rows, entry);
      if (!next.includes(entry)) return { entries: rows, updated: false };

      // Keep legacy document IDs, including those created by the static client.
      // New names get distinct auto IDs instead of collapsing Korean names into "anonymous".
      const old = snapshot.docs.find((doc) => nameKey(doc.data().name) === nameKey(entry.name));
      const ref = old ? old.ref : db.collection('leaderboard').doc();
      tx.set(ref, entry, { merge: true });
      return { entries: next, updated: true };
    });
  }

  // This small file is local to one server. Do not yield between reading and replacing it.
  const entries = upsertEntry(readLocal(), entry);
  if (!entries.includes(entry)) return { entries, updated: false };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temp = DATA_FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(entries, null, 2), 'utf8');
  fs.renameSync(temp, DATA_FILE);
  return { entries, updated: true };
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function serveFile(res, filePath) {
  const ext = path.extname(filePath);
  const typeMap = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg'
  };

  const contentType = typeMap[ext] || 'application/octet-stream';

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    res.writeHead(200, { 'Content-Type': contentType });
    // Static hosting keeps the Firebase client. Only this Node entry point advertises its API.
    if (filePath === path.join(ROOT_DIR, 'index.html')) {
      res.end(data.toString('utf8').replace('<head>', '<head><meta name="dust-api" content="/api/leaderboard">'));
      return;
    }
    res.end(data);
  });
}

async function parseBody(req) {
  return new Promise((resolve, reject) => {
    req.setEncoding('utf8');
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 1e6) {
        req.connection.destroy();
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host}`);

    if (urlObj.pathname === '/api/leaderboard') {
      if (req.method === 'GET') {
        const entries = await loadLeaderboard();
        sendJson(res, 200, { entries });
        return;
      }

      if (req.method === 'POST') {
        let body;
        try {
          body = await parseBody(req);
        } catch {
          sendJson(res, 400, { error: '잘못된 요청입니다.' });
          return;
        }
        const score = body?.score;
        if (!Number.isFinite(score) || score < 0 || !Number.isSafeInteger(Math.floor(score))) {
          sendJson(res, 400, { error: '유효하지 않은 점수입니다.' });
          return;
        }
        const name = typeof body.name === 'string' ? body.name.trim().normalize('NFC').slice(0, 32) : '';
        const result = await recordScore({
          name: name || '익명 노동자',
          score: Math.floor(score),
          submittedAt: new Date().toISOString()
        });
        sendJson(res, 201, result);
        return;
      }

      sendJson(res, 405, { error: '메서드를 지원하지 않습니다.' });
      return;
    }

    let requestedPath = urlObj.pathname === '/' ? '/index.html' : decodeURI(urlObj.pathname);
    const safePath = path.normalize(requestedPath).replace(/^\.\//, '/');
    let filePath = path.join(ROOT_DIR, safePath);

    if (!filePath.startsWith(ROOT_DIR)) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('잘못된 경로입니다.');
      return;
    }

    fs.stat(filePath, (err, stats) => {
      if (err || !stats.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      serveFile(res, filePath);
    });
  } catch (err) {
    console.error('Unhandled server error', err);
    sendJson(res, 500, { error: '서버 오류가 발생했습니다.' });
  }
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Dust Farm server listening on http://localhost:${server.address().port}`);
  });
}

module.exports = { server, recordScore };
