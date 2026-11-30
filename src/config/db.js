const mongoose = require('mongoose');

const connectDB = async () => {
  if (!process.env.MONGODB_URI) {
    console.error(`[MongoDB] Error: process.env.MONGODB_URI is undefined! Check that your .env file is loaded properly.`);
    return;
  }
  try {
    const conn = await mongoose.connect(process.env.MONGODB_URI, {
      serverSelectionTimeoutMS: 8000,
    });
    console.log(`[MongoDB] Connected successfully to host: ${conn.connection.host}, database: ${conn.connection.name}`);

    // One-time idempotent migration: update all legacy per_acre services to per_hour
    try {
      const SystemSetting = require('../models/SystemSetting');
      const Service = require('../models/Service');
      const flag = await SystemSetting.findOne({ key: 'migrated_services_to_per_hour_v1' }).lean();
      if (!flag) {
        const res = await Service.updateMany(
          { pricingModel: 'per_acre' },
          { $set: { pricingModel: 'per_hour' } }
        );
        await SystemSetting.findOneAndUpdate(
          { key: 'migrated_services_to_per_hour_v1' },
          { $set: { value: true } },
          { upsert: true }
        );
        console.log(`[Migration] Updated ${res.modifiedCount || 0} services from per_acre to per_hour.`);
      }
    } catch (migErr) {
      console.warn(`[Migration] per_hour migration warning: ${migErr.message}`);
    }

    return conn;
  } catch (error) {
    console.error(`[MongoDB] Connection failed: ${error.message}`);
    console.warn(`[MongoDB] ACTION REQUIRED: Add 0.0.0.0/0 to Network Access in MongoDB Atlas (https://cloud.mongodb.com) to allow Railway cloud IPs.`);
    console.log(`[MongoDB] Retrying connection in 8 seconds...`);
    setTimeout(connectDB, 8000);
  }
};

module.exports = connectDB;
