// The highest id ever given. It is the seq of sqlite_sequence, so it stays
// right when the trim removed every row.
export const HIGHEST_ID = `coalesce((SELECT seq FROM sqlite_sequence WHERE name = 'zukhruf_notify_queue'), 0)`;
