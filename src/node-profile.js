const deviceOf = (jid) => {
    const match = /^(\d+)(?::(\d+))?@/.exec(String(jid ?? ''));

    return match ? Number(match[2] ?? 0) : null;
};

const kindOf = (jid) => {
    const text = String(jid ?? '');
    if (text === 'status@broadcast') return 'status';
    if (text.endsWith('@broadcast')) return 'siaran';
    if (text.endsWith('@g.us')) return 'grup';
    if (text.endsWith('@lid')) return 'lid';
    if (text.endsWith('@s.whatsapp.net')) return 'nomor';

    return 'lain';
};

const encTypes = (frame) => {
    const content = Array.isArray(frame.content) ? frame.content : [];
    const types = content.filter((child) => child?.tag === 'enc').map((child) => String(child.attrs?.type ?? 'lain'));

    return types.length ? [...new Set(types)].sort().join('+') : 'tanpa-isi';
};

export function profileMessageNode(frame) {
    const attrs = frame?.attrs ?? {};
    const participant = attrs.participant ?? null;
    const sender = participant ?? attrs.from;
    const device = deviceOf(sender);

    return {
        asal: kindOf(attrs.from),
        perangkat: device === null ? 'tidak-diketahui' : device === 0 ? 'utama' : 'tertaut',
        antrean: attrs.offline !== undefined && attrs.offline !== null ? 'antrean-lama' : 'langsung',
        isi: encTypes(frame),
    };
}

export const profileLabel = (profile) => `${profile.asal}/${profile.perangkat}/${profile.antrean}/${profile.isi}`;

export function addProfile(tally, frame) {
    try {
        const label = profileLabel(profileMessageNode(frame));
        tally[label] = (tally[label] ?? 0) + 1;
    } catch {
        tally['tidak-terbaca'] = (tally['tidak-terbaca'] ?? 0) + 1;
    }
}
