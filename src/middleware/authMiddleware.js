const jwt = require('jsonwebtoken');
const User = require('../models/User');

const protect = async (req, res, next) => {
  let token;

  if (
    req.headers.authorization &&
    req.headers.authorization.startsWith('Bearer ')
  ) {
    token = req.headers.authorization.split(' ')[1];
  }

  if (!token) {
    return res.status(401).json({
      success: false,
      message: 'Not authorized. No access token provided.',
    });
  }

  try {
    const decoded = jwt.verify(
      token,
      process.env.JWT_SECRET || 'profarmer_super_secure_jwt_secret_key_2026_rural_saas'
    );

    const user = await User.findById(decoded.id);
    if (!user) {
      return res.status(401).json({
        success: false,
        message: 'The user belonging to this token no longer exists.',
      });
    }

    if (user.status === 'suspended') {
      return res.status(403).json({
        success: false,
        message: 'Your account has been suspended. Please contact platform support.',
      });
    }

    req.user = user;
    next();
  } catch (err) {
    return res.status(401).json({
      success: false,
      message: 'Invalid or expired token. Please log in again.',
      error: err.message,
    });
  }
};

const authorize = (...roles) => {
  return (req, res, next) => {
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: `Role (${req.user.role}) is not authorized to access this resource. Required: [${roles.join(', ')}]`,
      });
    }
    next();
  };
};

const optionalProtect = async (req, res, next) => {
  let token;
  if (
    req.headers.authorization &&
    req.headers.authorization.startsWith('Bearer ')
  ) {
    token = req.headers.authorization.split(' ')[1];
  }

  if (!token) {
    return next();
  }

  try {
    const decoded = jwt.verify(
      token,
      process.env.JWT_SECRET || 'profarmer_super_secure_jwt_secret_key_2026_rural_saas'
    );
    const user = await User.findById(decoded.id);
    if (user && user.status !== 'suspended') {
      req.user = user;
    }
  } catch (err) {
    // Continue unauthenticated if token invalid
  }
  next();
};

const requirePermission = (...requiredPermissions) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ success: false, message: 'Not authenticated.' });
    }
    // Superadmins ('admin') have unrestricted full access
    if (req.user.role === 'admin') {
      return next();
    }
    if (req.user.role !== 'staff') {
      return res.status(403).json({
        success: false,
        message: 'Console access requires Superadmin or Staff privileges.',
      });
    }
    const granted = Array.isArray(req.user.accessPermissions) ? req.user.accessPermissions : [];
    if (granted.includes('ALL') || requiredPermissions.some((perm) => granted.includes(perm))) {
      return next();
    }
    return res.status(403).json({
      success: false,
      message: `Access denied. Your staff role (${req.user.staffRoleTitle || 'Staff'}) lacks required permission: [${requiredPermissions.join(', ')}].`,
    });
  };
};

// Automatically ensures every successful state-changing request by any Staff or Superadmin is recorded in AuditLog
const auditAdminMutations = (req, res, next) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    return next();
  }
  // Skip read-only preview endpoints
  if (req.path === '/notifications/preview') {
    return next();
  }

  const requestStartedAt = new Date();
  res.on('finish', async () => {
    try {
      if (res.statusCode < 200 || res.statusCode >= 300 || !req.user) return;
      const AuditLog = require('../models/AuditLog');

      // Enrich any AuditLog entries created during this request with actor metadata
      const recentLogs = await AuditLog.find({
        adminId: req.user._id,
        createdAt: { $gte: requestStartedAt },
      });

      const actorRoleLabel = req.user.role === 'admin' ? 'superadmin' : 'staff';
      const roleTitle =
        req.user.role === 'admin'
          ? req.user.staffRoleTitle || 'Super Administrator'
          : req.user.staffRoleTitle || 'Staff Operator';

      if (recentLogs.length > 0) {
        await AuditLog.updateMany(
          { _id: { $in: recentLogs.map((l) => l._id) } },
          {
            $set: {
              adminName: req.user.name || '',
              adminEmail: req.user.email || req.user.phone || '',
              actorRole: actorRoleLabel,
              staffRoleTitle: roleTitle,
              ipAddress: req.ip || '',
            },
          }
        );
        return;
      }

      // Fallback auto-audit if controller didn't explicitly call AuditLog.create
      const sanitizedBody = { ...(req.body || {}) };
      delete sanitizedBody.password;
      delete sanitizedBody.currentPassword;
      delete sanitizedBody.newPassword;
      delete sanitizedBody.keySecret;
      delete sanitizedBody.webhookSecret;

      await AuditLog.create({
        adminId: req.user._id,
        adminName: req.user.name || '',
        adminEmail: req.user.email || req.user.phone || '',
        actorRole: actorRoleLabel,
        staffRoleTitle: roleTitle,
        action: `${req.method}_${req.path.replace(/^\/+/, '').replace(/\//g, '_').toUpperCase()}`,
        targetType: 'system',
        targetId: req.params?.id || req.user._id,
        details: {
          method: req.method,
          endpoint: req.originalUrl,
          changes: sanitizedBody,
        },
        ipAddress: req.ip || '',
      });
    } catch (err) {
      console.warn('Auto-audit middleware warning:', err.message);
    }
  });

  next();
};

module.exports = { protect, optionalProtect, authorize, requirePermission, auditAdminMutations };
