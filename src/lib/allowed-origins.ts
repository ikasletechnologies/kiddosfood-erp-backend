/** CORS_ORIGIN: comma-separated web addresses allowed to call the API and to listen to live notifications. Empty allows all. */
export const allowedOrigins = (process.env.CORS_ORIGIN || '').split(',').map(o => o.trim()).filter(Boolean);
