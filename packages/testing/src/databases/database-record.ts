// The labels of the records that older versions of this package wrote, which the reaper in reaper.ts still drops.

/** The label of a database record: the name of its database (ADR 0032). */
export const DATABASE_LABEL = 'dev.zukhruf.testing.database';

/** The label of a database record: the id of the server that holds its database. */
export const DATABASE_SERVER_LABEL = 'dev.zukhruf.testing.database.server';

/**
 * The label of a login record: the name of its login (ADR 0054). A login
 * record has its own labels, so no pass reads it as a database record.
 */
export const LOGIN_LABEL = 'dev.zukhruf.testing.login';

/** The label of a login record: the id of the server that holds its login. */
export const LOGIN_SERVER_LABEL = 'dev.zukhruf.testing.login.server';

/** The label of a login record: the database that holds the login's user. */
export const LOGIN_DATABASE_LABEL = 'dev.zukhruf.testing.login.database';
