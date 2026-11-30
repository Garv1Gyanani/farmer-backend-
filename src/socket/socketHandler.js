const jwt = require('jsonwebtoken');
const Booking = require('../models/Booking');
const { computeLiveDistanceAndEta } = require('../utils/trackingWindow');

let io = null;
const _lastPersistByBooking = new Map();
const SOCKET_PERSIST_THROTTLE_MS = 10 * 1000;

const initSocket = (socketIoInstance) => {
  io = socketIoInstance;

  // Optional JWT Authentication Middleware
  io.use((socket, next) => {
    try {
      const token =
        socket.handshake.auth?.token ||
        socket.handshake.headers?.authorization?.replace(/^Bearer\s+/i, '') ||
        socket.handshake.query?.token;

      if (token && process.env.JWT_SECRET) {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        socket.userId = decoded.id || decoded._id;
        socket.userRole = decoded.role;
      }
    } catch (err) {
      // Allow connection even if token expired or invalid; client can still emit join_*
      console.warn(`[Socket.IO] Handshake auth fallback for socket ${socket.id}: ${err.message}`);
    }
    next();
  });

  io.on('connection', (socket) => {
    console.log(`[Socket.IO] Client connected: ${socket.id}`);

    // Auto-join if authenticated via handshake
    if (socket.userId) {
      socket.join(`user:${socket.userId}`);
      console.log(`[Socket.IO] Socket ${socket.id} auto-joined user:${socket.userId}`);
    }
    if (socket.userRole) {
      socket.join(`role:${socket.userRole}`);
      console.log(`[Socket.IO] Socket ${socket.id} auto-joined role:${socket.userRole}`);
    }

    // Join user private room
    socket.on('join_user', (userId) => {
      if (userId) {
        socket.join(`user:${userId}`);
        console.log(`[Socket.IO] Socket ${socket.id} joined room user:${userId}`);
      }
    });

    // Join role room (e.g. role:admin, role:provider)
    socket.on('join_role', (role) => {
      if (role) {
        socket.join(`role:${role}`);
        console.log(`[Socket.IO] Socket ${socket.id} joined room role:${role}`);
      }
    });

    // Join booking live tracking room
    socket.on('join_booking', (bookingId) => {
      if (bookingId) {
        socket.join(`booking:${bookingId}`);
        console.log(`[Socket.IO] Socket ${socket.id} joined room booking:${bookingId}`);
      }
    });

    // Handle provider live GPS location broadcast (with throttled MongoDB persistence + ETA)
    socket.on('provider_location_update', async ({ bookingId, providerId, latitude, longitude, heading = 0, speed = 0 }) => {
      try {
        const lat = Number(latitude);
        const lng = Number(longitude);
        if (!bookingId || !Number.isFinite(lat) || !Number.isFinite(lng)) return;

        const nowMs = Date.now();
        const updatedAt = new Date(nowMs);
        let distanceKm = null;
        let etaMinutes = null;
        let estimatedArrival = null;

        const lastSaved = _lastPersistByBooking.get(String(bookingId)) || 0;
        if (nowMs - lastSaved >= SOCKET_PERSIST_THROTTLE_MS) {
          _lastPersistByBooking.set(String(bookingId), nowMs);
          const booking = await Booking.findById(bookingId).select('status parcelDetails.location');
          if (booking && ['assigned', 'in_progress'].includes(booking.status)) {
            const est = await computeLiveDistanceAndEta(
              bookingId,
              lat,
              lng,
              booking.parcelDetails?.location?.coordinates
            );
            distanceKm = est.distanceKm;
            etaMinutes = est.etaMinutes;
            estimatedArrival = est.estimatedArrival;

            await Booking.updateOne(
              { _id: bookingId },
              {
                $set: {
                  'liveTracking.latitude': lat,
                  'liveTracking.longitude': lng,
                  'liveTracking.heading': Number(heading) || 0,
                  'liveTracking.speed': Number(speed) || 0,
                  'liveTracking.distanceKm': distanceKm,
                  'liveTracking.etaMinutes': etaMinutes,
                  'liveTracking.estimatedArrival': estimatedArrival,
                  'liveTracking.updatedAt': updatedAt,
                },
              }
            );
          }
        }

        const payload = {
          bookingId: String(bookingId),
          providerId: providerId || socket.userId || null,
          latitude: lat,
          longitude: lng,
          heading: Number(heading) || 0,
          speed: Number(speed) || 0,
          ...(distanceKm != null ? { distanceKm } : {}),
          ...(etaMinutes != null ? { etaMinutes } : {}),
          ...(estimatedArrival ? { estimatedArrival } : {}),
          updatedAt,
        };

        io.to(`booking:${bookingId}`).emit('machinery_location_changed', payload);
        io.to('role:admin').emit('machinery_location_changed', payload);
      } catch (err) {
        console.warn(`[Socket.IO] provider_location_update error: ${err.message}`);
      }
    });

    socket.on('disconnect', () => {
      console.log(`[Socket.IO] Client disconnected: ${socket.id}`);
    });
  });
};

const getIO = () => {
  return io;
};

// Helper methods to emit from controllers
const emitToUser = (userId, event, data) => {
  if (io) {
    io.to(`user:${userId}`).emit(event, data);
  }
};

const emitToRole = (role, event, data) => {
  if (io) {
    io.to(`role:${role}`).emit(event, data);
  }
};

const emitToBooking = (bookingId, event, data) => {
  if (io) {
    io.to(`booking:${bookingId}`).emit(event, data);
  }
};

const broadcastEvent = (event, data) => {
  if (io) {
    io.emit(event, data);
  }
};

module.exports = {
  initSocket,
  getIO,
  emitToUser,
  emitToRole,
  emitToBooking,
  broadcastEvent,
};
