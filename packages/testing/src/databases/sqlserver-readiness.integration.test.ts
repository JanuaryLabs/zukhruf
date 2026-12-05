import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { test } from 'node:test';

import { DockerTestbed } from '../docker/index.ts';
import { SQL_SERVER_FULL_IMAGE, SqlServer } from './sqlserver.ts';

const docker = new DockerTestbed({ environment: process.env });

test('a dedicated SQL Server that refuses the login of sa after its ready line is ready once it takes the login', async (t) => {
  // Arrange: an image whose server starts with another password for sa and takes the fixture's password once it refused a login, as SQL Server 2022 refused sa 120 ms after its ready line on a loaded runner (#7358).
  const script = `#!/bin/bash
initial="Initial-$MSSQL_SA_PASSWORD"
MSSQL_SA_PASSWORD="$initial" /opt/mssql/bin/sqlservr | while IFS= read -r line; do
  printf '%s\\n' "$line"
  if [[ -z $changed && $line == *"Login failed for user 'sa'"* ]]; then
    changed=1
    SQLCMDPASSWORD="$initial" /opt/mssql-tools18/bin/sqlcmd -C -S 127.0.0.1 -U sa -Q "ALTER LOGIN sa WITH PASSWORD = N'$MSSQL_SA_PASSWORD'" &
  fi
done
`;
  const dockerfile = `FROM ${SQL_SERVER_FULL_IMAGE}
COPY late-password.sh /late-password.sh
CMD ["/bin/bash", "/late-password.sh"]
`;
  const image = `zukhruf-testing-sqlserver-late-password:${hash('sha256', dockerfile + script).slice(0, 12)}`;
  await docker.image(
    image,
    (client, building) =>
      client.images.build(
        {
          files: [
            { path: 'Dockerfile', data: dockerfile },
            { path: 'late-password.sh', data: script },
          ],
        },
        { t: image, platform: 'linux/amd64', ...building },
      ),
    { signal: t.signal },
  );

  // Act
  await using server = await new SqlServer({
    environment: process.env,
    image,
  }).start({ signal: t.signal });

  // Assert
  const container = await (
    await docker.client()
  ).containers.find(server.containerId);
  assert.ok(container, 'The dedicated server must have a container');
  const { output } = await container.logs();
  const { recordset } = await (
    await server.pool()
  )
    .request()
    .query<{ one: number }>('SELECT 1 AS one');
  assert.deepEqual(
    {
      refused: output.includes("Login failed for user 'sa'"),
      one: recordset[0]?.one,
    },
    { refused: true, one: 1 },
  );
});
