const { HttpError } = require('../services/httpError');

const catchAsync = (handler) => (req, res, next) => {
  Promise.resolve(handler(req, res, next)).catch(next);
};

function requireAuth(req, res, next) {
  if (!req.session?.userId) {
    return next(new HttpError(401, 'Authentication required'));
  }

  const user = req.app.locals.db.prepare('SELECT id, username FROM users WHERE id = ?')
    .get(req.session.userId);
  if (!user) {
    return req.session.destroy(() => next(new HttpError(401, 'Session is no longer valid')));
  }

  req.user = user;
  return next();
}

function ensureFavoritesPlaylist(db, userId) {
  const favorites = db.prepare(`
    SELECT id FROM playlists
    WHERE user_id = ? AND lower(name) = 'favorites'
    ORDER BY id LIMIT 1
  `).get(userId);
  if (favorites) {
    db.prepare(`
      UPDATE playlists
      SET name = 'Favorites', description = 'A playlist made for your listening.', cover_path = NULL
      WHERE id = ?
    `).run(favorites.id);
    return;
  }
  db.prepare("INSERT INTO playlists (user_id, name) VALUES (?, 'Favorites')").run(userId);
}

function parseId(value, label = 'id') {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new HttpError(400, `Invalid ${label}`);
  }
  return id;
}

module.exports = { catchAsync, ensureFavoritesPlaylist, requireAuth, parseId };
