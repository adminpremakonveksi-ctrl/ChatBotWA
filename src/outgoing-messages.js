import { AsyncLocalStorage } from 'node:async_hooks';
import { preparedRetryMessage, rememberRetryMessage } from './delivery.js';

export class OutgoingMessages {
    constructor(sessionKey) {
        this.sessionKey = sessionKey;
        this.context = new AsyncLocalStorage();
        this.ownRetries = new Map();
    }

    ownRetryOf(messageId) {
        return this.ownRetries.get(messageId) ?? null;
    }

    #rememberOwnRetry(messageId, participant) {
        this.ownRetries.delete(messageId);
        this.ownRetries.set(messageId, { participant: String(participant ?? ''), at: Date.now() });
        while (this.ownRetries.size > 200) this.ownRetries.delete(this.ownRetries.keys().next().value);
    }

    prepare(message) {
        const sending = this.context.getStore();
        if (!sending) return message;
        if (!sending.canSend()) {
            throw Object.assign(new Error('Pesan dibatalkan sebelum enkripsi'), { code: 'DELIVERY_CANCELLED' });
        }
        if (!sending.prepared) {
            const original = message.deviceSentMessage?.message ?? message;
            rememberRetryMessage(this.sessionKey, { key: sending.key, message: original });
            sending.prepared = true;
        }
        return message;
    }

    async retryOwnDevice(socket, key, participant, count, message, isCurrent) {
        const canSend = () => {
            if (!isCurrent()) throw new Error('Connection Closed');
            return true;
        };
        return this.context.run({ key, canSend, prepared: true }, async () => {
            canSend();
            await socket.relayMessage(key.remoteJid, message, {
                messageId: key.id,
                participant: { jid: participant, count },
                additionalAttributes: { recipient: key.remoteJid },
            });
            this.#rememberOwnRetry(key.id, participant);
        });
    }

    async sendMainDevice(socket, jid, message, messageId, canSend, participant) {
        if (!message || typeof socket.relayMessage !== 'function') return null;
        const key = { id: messageId, remoteJid: jid, fromMe: true };

        return this.context.run({ key, canSend, prepared: false }, async () => {
            if (!canSend()) return null;
            try {
                await socket.relayMessage(jid, message, {
                    messageId,
                    useUserDevicesCache: false,
                    participant: { jid: participant, count: 0 },
                });
            } catch (error) {
                if (error.code !== 'DELIVERY_CANCELLED') throw error;

                return null;
            }

            return { key, message };
        });
    }

    async send(socket, jid, content, messageId, canSend) {
        const key = { id: messageId, remoteJid: jid, fromMe: true };
        const prepared = preparedRetryMessage(this.sessionKey, key);
        return this.context.run({ key, canSend, prepared: Boolean(prepared) }, async () => {
            if (!canSend()) return;
            try {
                if (prepared && typeof socket.relayMessage === 'function') {
                    await socket.relayMessage(jid, prepared, { messageId, useUserDevicesCache: false });
                    return { key, message: prepared };
                }
                return await socket.sendMessage(jid, content, { messageId });
            } catch (error) {
                if (error.code !== 'DELIVERY_CANCELLED') throw error;
            }
        });
    }
}
