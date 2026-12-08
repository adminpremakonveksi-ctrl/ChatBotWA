const deviceChildren = (node) => (Array.isArray(node?.content) ? node.content : [])
    .filter((child) => child?.tag === 'device')
    .map((child) => child.attrs ?? {});

const split = (jid) => {
    const text = String(jid ?? '');
    const [head, server = ''] = text.split('@');
    const [user, device] = head.split(':');

    return { user, device: Number(device ?? 0), server, jid: text };
};

export const describeDeviceNode = (node) => {
    const account = split(node?.attrs?.jid);
    const devices = deviceChildren(node).map((attrs) => {
        const parsed = split(attrs.jid);
        const id = Number.isFinite(parsed.device) ? parsed.device : 0;

        return {
            id,
            jid: attrs.jid ?? null,
            user: parsed.user || account.user || null,
            type: attrs.type ?? null,
            added: attrs.added ?? null,
            removed: attrs.removed ?? null,
        };
    });

    return { account: account.user || null, devices };
};

export const describeDeviceChange = (before = [], after = []) => {
    const ids = (list) => new Set(list.map((device) => Number(device.id)));
    const previous = ids(before);
    const current = ids(after);

    return {
        added: after.filter((device) => !previous.has(Number(device.id))),
        removed: before.filter((device) => !current.has(Number(device.id))),
        count: after.length,
    };
};

const deviceText = (device) => `perangkat ${device.id}${device.type ? ` (${device.type})` : ''}`;

export function describeChangeText(change, account = null) {
    const parts = [];
    if (change.added.length) parts.push(`bertambah ${change.added.map(deviceText).join(', ')}`);
    if (change.removed.length) parts.push(`dilepas ${change.removed.map(deviceText).join(', ')}`);
    if (!parts.length) parts.push('daftar perangkat diperbarui');

    return `${parts.join('; ')}${account ? ` untuk +${account}` : ''}; jumlah perangkat sekarang ${change.count}`;
}

const state = new Map();

export const knownDevices = (key) => state.get(key)?.devices ?? [];

export function resetDevices(key = null) {
    if (key === null) state.clear();
    else state.delete(key);
}

export function noteDevices({ key, node, log, at = new Date() }) {
    const described = describeDeviceNode(node);
    if (!described.devices.length && !described.account) return null;
    const before = knownDevices(key);
    const change = describeDeviceChange(before, described.devices);
    state.set(key, { devices: described.devices, at });
    const text = describeChangeText(change, described.account);
    const detail = {
        akun: described.account,
        jumlah: change.count,
        bertambah: change.added.map((device) => device.id),
        dilepas: change.removed.map((device) => device.id),
        jenis: described.devices.map((device) => ({ id: device.id, jenis: device.type })),
    };

    log?.info(detail, `perangkat tertaut berubah: ${text}`);

    return change;
}

export function noteIdentity({ log, jid = null, message = '', at = new Date() }) {
    const parsed = split(jid);
    log?.warn(
        { quiet: true, jid, perangkat: Number.isFinite(parsed.device) ? parsed.device : null, pesan: String(message).slice(0, 120), pada: at.toISOString() },
        `identitas perangkat berubah: ${jid ?? 'pengirim tidak dikenal'}, perangkat ${Number.isFinite(parsed.device) ? parsed.device : 'tidak diketahui'}`,
    );
}
