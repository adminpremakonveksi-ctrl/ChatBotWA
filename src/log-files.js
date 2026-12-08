export const INCIDENT_NAME = /^kejadian-\d{4}-\d{2}-\d{2}-\d{6}(?:-\d+)?\.log$/;

export const isIncidentFile = (name) => INCIDENT_NAME.test(String(name ?? ''));

const PRINTED_TIME = /^(?:\[|===== )?\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/;
const JSON_TIME = /"time":(\d{10,16})/;

export function logLineTime(line) {
    const text = String(line ?? '');
    const stamped = text.match(JSON_TIME);

    if (stamped) {
        const at = new Date(Number(stamped[1]));

        if (!Number.isNaN(at.getTime())) return at;
    }

    const printed = text.match(PRINTED_TIME);

    if (!printed) return null;

    const [, year, month, day, hour, minute, second] = printed.map(Number);

    return new Date(year, month - 1, day, hour, minute, second);
}
