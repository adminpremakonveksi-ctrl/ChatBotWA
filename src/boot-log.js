import os from 'node:os';

export function bootFacts({ boot, version, folder, database, uptimeMinutes = Math.round(os.uptime() / 60), now = new Date(), lastBeat = null }) {
    const environment = {
        versi: version,
        node: process.version,
        os: `${os.type()} ${os.release()} (${os.arch()})`,
        komputerNyalaMenit: uptimeMinutes,
        zonaWaktu: Intl.DateTimeFormat().resolvedOptions().timeZone,
        jamUtc: now.toISOString(),
        folder,
        database,
        hentiTerakhir: boot.abrupt ? 'tanpa ditutup rapi' : 'ditutup rapi',
        denyutTerakhir: lastBeat ? { pada: lastBeat.pada ?? null, keadaan: lastBeat.keadaan ?? null } : null,
    };
    const abrupt = boot.abrupt
        ? {
            terakhirHidup: boot.lastAliveAt,
            menitMati: boot.downMinutes,
            komputerBaruNyala: boot.downMinutes != null && uptimeMinutes <= boot.downMinutes,
        }
        : null;

    return { environment, abrupt };
}
