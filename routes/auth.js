const express = require('express');
const bcrypt = require('bcryptjs');
const { HttpError } = require('../services/httpError');
const { catchAsync, ensureFavoritesPlaylist, requireAuth } = require('./helpers');

const DUMMY_HASH = '$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';

function validateCredentials(body) {
  const username = typeof body?.username === 'string' ? body.username.trim() : '';
  const password = typeof body?.password === 'string' ? body.password : '';
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
    throw new HttpError(400, 'Username must be 3–32 characters using letters, numbers, dots, dashes, or underscores');
  }
  if (password.length < 8 || password.length > 72 || Buffer.byteLength(password, 'utf8') > 72) {
    throw new HttpError(400, 'Password must be 8–72 bytes long');
  }
  return { username, password };
}

function regenerateSession(req) {
  return new Promise((resolve, reject) => req.session.regenerate((error) => error ? reject(error) : resolve()));
}

function saveSession(req) {
  return new Promise((resolve, reject) => req.session.save((error) => error ? reject(error) : resolve()));
}

module.exports = function createAuthRouter({ db, loginLimiter }) {
  const router = express.Router();

  router.post('/register', catchAsync(async (req, res) => {
    const { username, password } = validateCredentials(req.body);
    const passwordHash = await bcrypt.hash(password, 12);
    let userId;
    try {
      userId = db.transaction(() => {
        const result = db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)').run(username, passwordHash);
        const createdUserId = Number(result.lastInsertRowid);
        ensureFavoritesPlaylist(db, createdUserId);
        return createdUserId;
      })();
    } catch (error) {
      if (String(error.code).startsWith('SQLITE_CONSTRAINT')) throw new HttpError(409, 'Username already taken');
      throw error;
    }
    await regenerateSession(req);
    req.session.userId = userId;
    await saveSession(req);
    res.status(201).json({ user: { id: userId, username } });
  }));

  router.post('/login', loginLimiter, catchAsync(async (req, res) => {
    const { username, password } = validateCredentials(req.body);
    const user = db.prepare('SELECT id, username, password_hash FROM users WHERE username = ?').get(username);
    const valid = await bcrypt.compare(password, user?.password_hash || DUMMY_HASH);
    if (!user || !valid) throw new HttpError(401, 'Invalid username or password');
    ensureFavoritesPlaylist(db, user.id);
    await regenerateSession(req);
    req.session.userId = user.id;
    await saveSession(req);
    res.json({ user: { id: user.id, username: user.username } });
  }));

  router.post('/logout', requireAuth, catchAsync(async (req, res) => {
    await new Promise((resolve, reject) => req.session.destroy((error) => error ? reject(error) : resolve()));
    res.clearCookie('novastream.sid');
    res.json({ success: true });
  }));

  router.get('/me', requireAuth, (req, res) => {
    res.json({ user: req.user });
  });

  return router;
};
