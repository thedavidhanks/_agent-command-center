// The WebSocket endpoint at /ws. It forwards every event on the bus to every
// connected browser as JSON (spec section 11, item 2).
import type { FastifyPluginAsync } from 'fastify';
import type { EventBus, ServerEvent } from '../../shared/events.js';

export interface WsRoutesOptions {
  bus: EventBus;
  instance: string;
  version: string;
}

export const wsRoutes: FastifyPluginAsync<WsRoutesOptions> = async (app, { bus, instance, version }) => {
  app.get('/ws', { websocket: true }, (socket) => {
    const send = (event: ServerEvent) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(event));
    };
    send({ type: 'hello', at: new Date().toISOString(), data: { instance, version } });
    const unsubscribe = bus.subscribe(send);
    socket.on('close', unsubscribe);
    socket.on('error', unsubscribe);
  });
};
