import type mssql from 'mssql';

type TediousConnection = Parameters<
  NonNullable<mssql.config['beforeConnect']>
>[0];

/**
 * mssql's beforeConnect hook: the TLS socket ends with its connection. tedious
 * runs TLS over a stream pair and destroys only the network socket at close
 * (tedious/lib/connection.js:1415-1419), and Bun never collects the TLS socket
 * that stays open. A rerouted login opens a second one before the end.
 */
export function endTlsWithConnection(connection: TediousConnection): void {
  connection.on('secure', (tls) => {
    connection.once('end', () => {
      tls.destroy();
    });
  });
}
