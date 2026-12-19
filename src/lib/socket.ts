import { Server as SocketIOServer } from 'socket.io';
import { Server as HttpServer } from 'http';
import { JwtUtil } from './jwt.util';
import { allowedOrigins } from './allowed-origins';

const HQ_ROOM = 'super-admin';
const franchiseRoom = (franchiseId: string) => `franchise:${franchiseId}`;

class SocketService {
  private _io: SocketIOServer | null = null;

  public init(httpServer: HttpServer) {
    this._io = new SocketIOServer(httpServer, {
      cors: { origin: allowedOrigins.length ? allowedOrigins : '*', methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'] }
    });

    // Orders carry customer names and amounts: only a signed-in user may
    // listen, and the room comes from the login, never from the client.
    this._io.use((socket, next) => {
      const token = socket.handshake.auth?.token;
      const user = typeof token === 'string' && token ? JwtUtil.verifyAccessToken(token) : null;
      if (!user) return next(new Error('UNAUTHORIZED'));
      socket.data.user = user;
      next();
    });

    this._io.on('connection', (socket) => {
      const { role, franchiseId } = socket.data.user;
      if (role === 'SUPER_ADMIN') socket.join(HQ_ROOM);
      else if (franchiseId) socket.join(franchiseRoom(franchiseId));

      socket.on('disconnect', () => {
         console.log(`🔌 Client disconnected: ${socket.id}`);
      });
    });
  }

  /** Tells HQ and the franchise concerned; no other franchise hears of it. */
  public notify(event: string, franchiseId: string | null | undefined, payload: unknown) {
    this.io.to(franchiseId ? [HQ_ROOM, franchiseRoom(franchiseId)] : [HQ_ROOM]).emit(event, payload);
  }

  public get io() {
    if (!this._io) {
      throw new Error("Socket.io has not been initialized. Please call init() first.");
    }
    return this._io;
  }
}

export default new SocketService();
