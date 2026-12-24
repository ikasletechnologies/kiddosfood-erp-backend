import 'dotenv/config';
import './lib/startup-checks'; // must stay first after dotenv: fails fast on bad JWT config
import app from './app';
import { createServer } from 'http';
import SocketService from './lib/socket';
import { initChatSocket } from './modules/chat/chat.socket';
import { startShippingJobs } from './modules/shipping/shipping.jobs';
import { startOnlinePaymentSweep } from './modules/razorpay/online-payment.service';
import { startOnlineStoreSync } from './modules/online-store/online-order.service';

const PORT = process.env.PORT || 5000;

// Wrap Express with Node HTTP Server for Socket.io
const httpServer = createServer(app);

// Initialize WebSockets
SocketService.init(httpServer);
// Authenticated /chat namespace (Super Admin ⇄ Franchise chat)
initChatSocket(SocketService.io);

// Restarting server to pick up controller changes //
httpServer.listen(PORT, () => {
  console.log(`🚀 Server is running on port ${PORT} (Reloaded)`);
  console.log(`🔌 WebSocket server active`);
  startOnlineStoreSync();
  startShippingJobs();
  startOnlinePaymentSweep();
});
// Reload trigger: 2026-10-11T11:55:00

