export const safeWrite = (work) => {
    try {
        return work();
    } catch {
        return null;
    }
};
