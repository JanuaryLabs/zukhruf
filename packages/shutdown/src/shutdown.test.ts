import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe } from 'node:test';

import { build } from 'esbuild';

import { ConnectionFailedError, Docker } from '@zukhruf/docker';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

// Only a container makes a process PID 1. The kernel does not apply the
// default action of a signal to PID 1, so there the process cannot die by
// its termination signal (ADR 0001).
const nodeImage = 'node:26-alpine';
const noEngine = await (async () => {
  try {
    const docker = await Docker.connect({
      clock: globalThis,
      environment: process.env,
    });
    await docker[Symbol.asyncDispose]();
    return false;
  } catch (error) {
    if (error instanceof ConnectionFailedError) {
      return 'no Docker engine answers';
    }
    throw error;
  }
})();

/**
 * `source` with each module that it imports inlined: one script that a
 * container runs with Node.js alone. The image installs nothing, and a remote
 * engine has none of this machine's files, so the script carries its code.
 */
async function bundled(source: string): Promise<string> {
  const { outputFiles } = await build({
    stdin: { contents: source, resolveDir: import.meta.dirname, loader: 'ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    conditions: ['@zukhruf/source'],
    write: false,
    logLevel: 'silent',
  });
  const [script] = outputFiles;
  assert.ok(script, 'esbuild must give one script');
  return script.text;
}

// The package acts on the whole process: its termination signals, its crash
// events and the way it ends. Thus each test runs a real program in its own
// Node.js process, and reads what the program wrote and how it ended. The
// shell turns core dumps off, because the default action of SIGQUIT writes
// one, and exec keeps the process id, so a signal goes to Node.js.
async function run(signal: AbortSignal, program: string) {
  const started = await new Command(
    '/bin/sh',
    [
      '-c',
      'ulimit -c 0 && exec "$0" "$@"',
      process.execPath,
      '--input-type=module',
      '--eval',
      program,
    ],
    {
      name: 'the program',
      env: process.env,
      clock: globalThis,
      cwd: join(import.meta.dirname, '..'),
      // A test that times out does not reach its disposal, so its cancel
      // ends the program. SIGTERM would only start a shutdown, so SIGKILL
      // follows it at once.
      grace: 0,
    },
  ).start({ signal });
  const stdout: string[] = [];
  const lines = started.lines()[Symbol.asyncIterator]();
  return {
    send(signal: NodeJS.Signals) {
      started.signal(signal);
    },
    /** Writes a line to the standard input of the program. */
    write(line: string) {
      started.stdin.write(`${line}\n`);
    },
    /** Reads the output of the program until it writes this line, and gives the lines so far. */
    async wrote(expected: string) {
      for (
        let next = await lines.next();
        !next.done;
        next = await lines.next()
      ) {
        stdout.push(next.value);
        if (next.value === expected) {
          return [...stdout];
        }
      }
      assert.fail(
        `The program ended before it wrote "${expected}". It wrote: ${JSON.stringify(stdout)}. Standard error: ${started.stderrTail()}`,
      );
    },
    /** Waits for the end of the program. */
    async ended() {
      for (
        let next = await lines.next();
        !next.done;
        next = await lines.next()
      ) {
        stdout.push(next.value);
      }
      const end = await started.ended;
      return { end, stdout, stderr: started.stderrTail() };
    },
    async [Symbol.asyncDispose]() {
      await started[Symbol.asyncDispose]();
    },
  };
}

describe('Shutdown', () => {
  test('a second termination signal ends a shutdown whose cleanup does not end, at once and by that signal', async (t) => {
    // Arrange
    await using program = await run(
      t.signal,
      `
        import { aborted } from 'node:util';
        import { Shutdown } from '@zukhruf/shutdown';

        using shutdown = new Shutdown();
        await using resource = {
          async [Symbol.asyncDispose]() {
            console.log('cleanup started');
            setInterval(() => {}, 1_000);
            await new Promise(() => {});
          },
        };
        const work = setInterval(() => {}, 1_000);
        console.log('ready');
        await aborted(shutdown.signal, work);
        clearInterval(work);
      `,
    );
    await program.wrote('ready');
    program.send('SIGINT');
    await program.wrote('cleanup started');

    // Act
    program.send('SIGINT');
    const { end, stdout } = await program.ended();

    // Assert
    assert.deepEqual(end, { signal: 'SIGINT' });
    assert.deepEqual(stdout, ['ready', 'cleanup started']);
  });

  test('a listener of another package for the termination signal does not keep the process from dying by it', async (t) => {
    // Arrange
    await using program = await run(
      t.signal,
      `
        import { aborted } from 'node:util';
        import { Shutdown } from '@zukhruf/shutdown';

        using shutdown = new Shutdown();
        process.on('SIGINT', () => console.log('the other listener ran'));
        const work = setInterval(() => {}, 1_000);
        console.log('ready');
        await aborted(shutdown.signal, work);
        clearInterval(work);
      `,
    );
    await program.wrote('ready');

    // Act
    program.send('SIGINT');
    const { end, stdout } = await program.ended();

    // Assert
    assert.deepEqual(end, { signal: 'SIGINT' });
    assert.deepEqual(stdout, ['ready', 'the other listener ran']);
  });

  test('a crash during the cleanup of a crash ends the process at once, with exit code 1', async (t) => {
    // Arrange
    await using program = await run(
      t.signal,
      `
        import { aborted } from 'node:util';
        import { Shutdown } from '@zukhruf/shutdown';

        using shutdown = new Shutdown();
        await using resource = {
          async [Symbol.asyncDispose]() {
            console.log('cleanup started');
            setTimeout(() => {
              throw new Error('the cleanup crashed');
            });
            setInterval(() => {}, 1_000);
            await new Promise(() => {});
          },
        };
        const work = setInterval(() => {}, 1_000);
        setTimeout(() => {
          throw new Error('the work crashed');
        });
        await aborted(shutdown.signal, work);
        clearInterval(work);
      `,
    );

    // Act
    const { end, stdout, stderr } = await program.ended();

    // Assert
    assert.deepEqual(end, { exitCode: 1 });
    assert.deepEqual(stdout, ['cleanup started']);
    assert.match(stderr, /Error: the work crashed/);
    assert.match(stderr, /Error: the cleanup crashed/);
  });

  test('a termination signal during the cleanup of a crash ends the process at once, by that signal', async (t) => {
    // Arrange
    await using program = await run(
      t.signal,
      `
        import { aborted } from 'node:util';
        import { Shutdown } from '@zukhruf/shutdown';

        using shutdown = new Shutdown();
        await using resource = {
          async [Symbol.asyncDispose]() {
            console.log('cleanup started');
            setInterval(() => {}, 1_000);
            await new Promise(() => {});
          },
        };
        const work = setInterval(() => {}, 1_000);
        setTimeout(() => {
          throw new Error('the work crashed');
        });
        await aborted(shutdown.signal, work);
        clearInterval(work);
      `,
    );
    await program.wrote('cleanup started');

    // Act
    program.send('SIGINT');
    const { end, stdout } = await program.ended();

    // Assert
    assert.deepEqual(end, { signal: 'SIGINT' });
    assert.deepEqual(stdout, ['cleanup started']);
  });

  test('a crash during the cleanup of a termination signal ends the process at once, by that signal, also while a call waits in the thread pool', async (t) => {
    // Arrange
    // The key derivation keeps a thread of the thread pool of Node.js busy
    // for minutes, as a read of a pipe that no program writes does. An exit
    // that waits for the thread pool, as process.exit() does, then does not
    // end.
    await using program = await run(
      t.signal,
      `
        import { pbkdf2 } from 'node:crypto';
        import { aborted } from 'node:util';
        import { Shutdown } from '@zukhruf/shutdown';

        using shutdown = new Shutdown();
        await using resource = {
          async [Symbol.asyncDispose]() {
            console.log('cleanup started');
            pbkdf2('password', 'salt', 1_000_000_000, 64, 'sha512', () => {});
            setTimeout(() => {
              throw new Error('the cleanup crashed');
            });
            setInterval(() => {}, 1_000);
            await new Promise(() => {});
          },
        };
        const work = setInterval(() => {}, 1_000);
        console.log('ready');
        await aborted(shutdown.signal, work);
        clearInterval(work);
      `,
    );
    await program.wrote('ready');

    // Act
    program.send('SIGINT');
    const { end, stdout, stderr } = await program.ended();

    // Assert
    assert.deepEqual(end, { signal: 'SIGINT' });
    assert.deepEqual(stdout, ['ready', 'cleanup started']);
    assert.match(stderr, /Error: the cleanup crashed/);
  });

  test('work that throws the abort reason of a termination signal, and that no code catches, still ends by the signal', async (t) => {
    // Arrange
    await using program = await run(
      t.signal,
      `
        import { aborted } from 'node:util';
        import { Shutdown } from '@zukhruf/shutdown';

        using shutdown = new Shutdown();
        await using resource = {
          async [Symbol.asyncDispose]() {
            console.log('cleanup ran');
          },
        };
        const work = setInterval(() => {}, 1_000);
        console.log('ready');
        await aborted(shutdown.signal, work);
        clearInterval(work);
        shutdown.signal.throwIfAborted();
      `,
    );
    await program.wrote('ready');

    // Act
    program.send('SIGINT');
    const { end, stdout, stderr } = await program.ended();

    // Assert
    assert.deepEqual(end, { signal: 'SIGINT' });
    assert.deepEqual(stdout, ['ready', 'cleanup ran']);
    assert.match(stderr, /\[AbortError\]: The process received SIGINT/);
  });

  test('an uncaught exception aborts the signal with the error, the cleanup runs, and the process exits with code 1', async (t) => {
    // Arrange
    await using program = await run(
      t.signal,
      `
        import { aborted } from 'node:util';
        import { Shutdown } from '@zukhruf/shutdown';

        using shutdown = new Shutdown();
        await using resource = {
          async [Symbol.asyncDispose]() {
            console.log('cleanup ran');
          },
        };
        const work = setInterval(() => {}, 1_000);
        const crash = new Error('the work crashed');
        setTimeout(() => {
          throw crash;
        });
        await aborted(shutdown.signal, work);
        clearInterval(work);
        console.log(\`the reason is the error: \${shutdown.signal.reason === crash}\`);
      `,
    );

    // Act
    const { end, stdout, stderr } = await program.ended();

    // Assert
    assert.deepEqual(end, { exitCode: 1 });
    assert.deepEqual(stdout, ['the reason is the error: true', 'cleanup ran']);
    assert.match(stderr, /Error: the work crashed/);
  });

  test('an unhandled rejection of a value that is not an error aborts the signal with that value, the cleanup runs, and the process exits with code 1', async (t) => {
    // Arrange
    await using program = await run(
      t.signal,
      `
        import { aborted } from 'node:util';
        import { Shutdown } from '@zukhruf/shutdown';

        using shutdown = new Shutdown();
        await using resource = {
          async [Symbol.asyncDispose]() {
            console.log('cleanup ran');
          },
        };
        const work = setInterval(() => {}, 1_000);
        void Promise.reject('the work failed');
        await aborted(shutdown.signal, work);
        clearInterval(work);
        console.log(\`the reason: \${shutdown.signal.reason}\`);
      `,
    );

    // Act
    const { end, stdout, stderr } = await program.ended();

    // Assert
    assert.deepEqual(end, { exitCode: 1 });
    assert.deepEqual(stdout, ['the reason: the work failed', 'cleanup ran']);
    assert.match(stderr, /the work failed/);
  });

  test('a crash keeps an exit code that the program set', async (t) => {
    // Arrange
    await using program = await run(
      t.signal,
      `
        import { aborted } from 'node:util';
        import { Shutdown } from '@zukhruf/shutdown';

        using shutdown = new Shutdown();
        const work = setInterval(() => {}, 1_000);
        process.exitCode = 3;
        setTimeout(() => {
          throw new Error('the work crashed');
        });
        await aborted(shutdown.signal, work);
        clearInterval(work);
      `,
    );

    // Act
    const { end } = await program.ended();

    // Assert
    assert.deepEqual(end, { exitCode: 3 });
  });

  void test.each(
    ['SIGINT', 'SIGTERM', 'SIGHUP'] as const,
    (terminationSignal) =>
      test(`${terminationSignal} aborts the signal with an AbortError that names it, the cleanup runs, and then the process dies by ${terminationSignal}`, async (t) => {
        // Arrange
        await using program = await run(
          t.signal,
          `
          import { aborted } from 'node:util';
          import { Shutdown } from '@zukhruf/shutdown';

          using shutdown = new Shutdown();
          await using resource = {
            async [Symbol.asyncDispose]() {
              await new Promise((resolve) => setImmediate(resolve));
              console.log('cleanup ran');
            },
          };
          const work = setInterval(() => {}, 1_000);
          console.log('ready');
          await aborted(shutdown.signal, work);
          clearInterval(work);
          const { reason } = shutdown.signal;
          console.log(\`\${reason instanceof DOMException} \${reason.name}: \${reason.message}\`);
        `,
        );
        await program.wrote('ready');

        // Act
        program.send(terminationSignal);
        const { end, stdout } = await program.ended();

        // Assert
        assert.deepEqual(end, { signal: terminationSignal });
        assert.deepEqual(stdout, [
          'ready',
          `true AbortError: The process received ${terminationSignal}`,
          'cleanup ran',
        ]);
      }),
  );

  void test.each(
    ['SIGINT', 'SIGTERM', 'SIGHUP'] as const,
    (terminationSignal) =>
      test(`after ${terminationSignal}, the reason is a TerminationSignalReceived whose terminationSignal is ${terminationSignal}`, async (t) => {
        // Arrange
        await using program = await run(
          t.signal,
          `
            import { aborted } from 'node:util';
            import { Shutdown, TerminationSignalReceived } from '@zukhruf/shutdown';

            using shutdown = new Shutdown();
            const work = setInterval(() => {}, 1_000);
            console.log('ready');
            await aborted(shutdown.signal, work);
            clearInterval(work);
            const { reason } = shutdown.signal;
            console.log(\`\${reason instanceof TerminationSignalReceived} \${reason.terminationSignal}\`);
          `,
        );
        await program.wrote('ready');

        // Act
        program.send(terminationSignal);
        const { stdout } = await program.ended();

        // Assert
        assert.deepEqual(stdout, ['ready', `true ${terminationSignal}`]);
      }),
  );

  const crashes = [
    {
      crash: 'an uncaught exception',
      code: `setTimeout(() => {
               throw new Error('the work crashed');
             });`,
      reason: 'Error: the work crashed',
    },
    {
      crash: 'an unhandled rejection with an AbortError',
      code: `void Promise.reject(new DOMException('the request was aborted', 'AbortError'));`,
      reason: 'AbortError: the request was aborted',
    },
  ];
  void test.each(crashes, ({ crash, code, reason }) =>
    test(`after ${crash}, the reason is not a TerminationSignalReceived`, async (t) => {
      // Arrange
      await using program = await run(
        t.signal,
        `
          import { aborted } from 'node:util';
          import { Shutdown, TerminationSignalReceived } from '@zukhruf/shutdown';

          using shutdown = new Shutdown();
          const work = setInterval(() => {}, 1_000);
          ${code}
          await aborted(shutdown.signal, work);
          clearInterval(work);
          const { reason } = shutdown.signal;
          console.log(\`\${reason instanceof TerminationSignalReceived} \${reason}\`);
        `,
      );

      // Act
      const { stdout } = await program.ended();

      // Assert
      assert.deepEqual(stdout, [`false ${reason}`]);
    }),
  );

  void test.each(
    ['SIGINT', 'SIGTERM', 'SIGHUP'] as const,
    (terminationSignal) =>
      test(`a program that calls process.exit() after its cleanup, while a timer still runs, dies by ${terminationSignal}`, async (t) => {
        // Arrange
        await using program = await run(
          t.signal,
          `
            import { once } from 'node:events';
            import { Shutdown } from '@zukhruf/shutdown';

            const shutdown = new Shutdown();
            setInterval(() => {}, 1_000);
            console.log('ready');
            await once(shutdown.signal, 'abort');
            console.log('cleanup ran');
            process.exit();
          `,
        );
        await program.wrote('ready');

        // Act
        program.send(terminationSignal);
        const { end, stdout } = await program.ended();

        // Assert
        assert.deepEqual(end, { signal: terminationSignal });
        assert.deepEqual(stdout, ['ready', 'cleanup ran']);
      }),
  );

  const exitsAfterACrash = [
    { failureCode: 'no failure code', code: '', exitCode: 1 },
    {
      failureCode: 'the failure code 3',
      code: 'process.exitCode = 3;',
      exitCode: 3,
    },
  ];
  void test.each(exitsAfterACrash, ({ failureCode, code, exitCode }) =>
    test(`after an uncaught exception, a program that sets ${failureCode} and calls process.exit() after its cleanup, while a timer still runs, exits with code ${exitCode}`, async (t) => {
      // Arrange
      await using program = await run(
        t.signal,
        `
          import { once } from 'node:events';
          import { Shutdown } from '@zukhruf/shutdown';

          const shutdown = new Shutdown();
          setInterval(() => {}, 1_000);
          setTimeout(() => {
            throw new Error('the work crashed');
          });
          await once(shutdown.signal, 'abort');
          console.log('cleanup ran');
          ${code}
          process.exit();
        `,
      );

      // Act
      const { end, stdout } = await program.ended();

      // Assert
      assert.deepEqual(end, { exitCode });
      assert.deepEqual(stdout, ['cleanup ran']);
    }),
  );

  test('with no stop request, a program that sets exit code 1 and calls process.exit(), while a timer still runs, exits with code 1', async (t) => {
    // Arrange
    await using program = await run(
      t.signal,
      `
        import { Shutdown } from '@zukhruf/shutdown';

        const shutdown = new Shutdown();
        setInterval(() => {}, 1_000);
        console.log('cleanup ran');
        process.exitCode = 1;
        process.exit();
      `,
    );

    // Act
    const { end, stdout } = await program.ended();

    // Assert
    assert.deepEqual(end, { exitCode: 1 });
    assert.deepEqual(stdout, ['cleanup ran']);
  });

  test('a program that does not call process.exit() after its cleanup, while a timer still runs, lives on until a second termination signal ends it', async (t) => {
    // Arrange
    await using program = await run(
      t.signal,
      `
        import { once } from 'node:events';
        import { Shutdown } from '@zukhruf/shutdown';

        const shutdown = new Shutdown();
        let cleaned = false;
        setInterval(() => {
          if (cleaned) console.log('the timer still runs');
        }, 10);
        console.log('ready');
        await once(shutdown.signal, 'abort');
        console.log('cleanup ran');
        cleaned = true;
      `,
    );
    await program.wrote('ready');
    program.send('SIGTERM');
    const lines = await program.wrote('the timer still runs');

    // Act
    // Not the signal of the cause, so the end shows which of the two ended it.
    program.send('SIGINT');
    const { end } = await program.ended();

    // Assert
    assert.deepEqual(lines, ['ready', 'cleanup ran', 'the timer still runs']);
    assert.deepEqual(end, { signal: 'SIGINT' });
  });

  void test.each(
    ['using shutdown = new Shutdown();', 'const shutdown = new Shutdown();'],
    (declaration) =>
      test.each([0, 3], (exitCode) =>
        test(`a program with \`${declaration}\` and no stop request ends when its work ends, with its own exit code ${exitCode}`, async (t) => {
          // Arrange
          await using program = await run(
            t.signal,
            `
              import { Shutdown } from '@zukhruf/shutdown';

              ${declaration}
              process.exitCode = ${exitCode};
            `,
          );

          // Act
          const { end } = await program.ended();

          // Assert
          assert.deepEqual(
            { declaration, end },
            { declaration, end: { exitCode } },
          );
        }),
      ),
  );

  test('the end of the scope with no stop request aborts the signal, stops listening, and leaves the exit of the process alone', async (t) => {
    // Arrange
    const program = `
        import { Shutdown } from '@zukhruf/shutdown';

        const signal = (() => {
          using shutdown = new Shutdown();
          return shutdown.signal;
        })();
        console.log(\`\${signal.reason.name}: \${signal.reason.message}\`);
        console.log('scope ended');
      `;
    await using ends = await run(t.signal, program);
    await using waits = await run(
      t.signal,
      `${program}\nsetInterval(() => {}, 1_000);`,
    );
    await using crashes = await run(
      t.signal,
      `${program}\nsetTimeout(() => {\n  throw new Error('a crash after the scope');\n});`,
    );

    // Act
    const ended = await ends.ended();
    const linesBeforeSignal = await waits.wrote('scope ended');
    waits.send('SIGINT');
    const waited = await waits.ended();
    const crashed = await crashes.ended();

    // Assert
    assert.deepEqual(
      { end: ended.end, stdout: ended.stdout },
      {
        end: { exitCode: 0 },
        stdout: ['AbortError: The shutdown scope ended', 'scope ended'],
      },
    );
    assert.deepEqual(linesBeforeSignal, [
      'AbortError: The shutdown scope ended',
      'scope ended',
    ]);
    assert.deepEqual(waited.end, { signal: 'SIGINT' });
    assert.deepEqual(crashed.end, { exitCode: 1 });
    assert.match(crashed.stderr, /Error: a crash after the scope/);
  });

  test('a stop request that came before the end of the scope stays: the reason is kept, and the process still dies by the signal', async (t) => {
    // Arrange
    await using program = await run(
      t.signal,
      `
        import { aborted } from 'node:util';
        import { Shutdown } from '@zukhruf/shutdown';

        const signal = await (async () => {
          using shutdown = new Shutdown();
          const work = setInterval(() => {}, 1_000);
          console.log('ready');
          await aborted(shutdown.signal, work);
          clearInterval(work);
          return shutdown.signal;
        })();
        console.log(\`after the scope: \${signal.reason.message}\`);
      `,
    );
    await program.wrote('ready');

    // Act
    program.send('SIGINT');
    const { end, stdout } = await program.ended();

    // Assert
    assert.deepEqual(end, { signal: 'SIGINT' });
    assert.deepEqual(stdout, [
      'ready',
      'after the scope: The process received SIGINT',
    ]);
  });

  const asPidOne = [
    { stopRequest: 'SIGINT', exitCode: 130, cleanup: 'ends' },
    { stopRequest: 'SIGTERM', exitCode: 143, cleanup: 'ends' },
    { stopRequest: 'SIGHUP', exitCode: 129, cleanup: 'ends' },
    { stopRequest: 'SIGTERM', exitCode: 143, cleanup: 'crashes' },
  ] as const;
  void test.each(asPidOne, ({ stopRequest, exitCode, cleanup }) =>
    test(
      `as PID 1 in a container, ${stopRequest} ends the process with exit code ${exitCode} when the cleanup ${cleanup}`,
      { skip: noEngine },
      async (t) => {
        // Arrange
        await using docker = await Docker.connect({
          clock: globalThis,
          environment: process.env,
        });
        if ((await docker.images.inspect(nodeImage)) === undefined) {
          await docker.images.pull(nodeImage);
        }
        const cleanupCode =
          cleanup === 'ends'
            ? `console.log('cleanup ran');`
            : `console.log('cleanup started');
               setTimeout(() => {
                 throw new Error('the cleanup crashed');
               });
               setInterval(() => {}, 1_000);
               await new Promise(() => {});`;
        await using container = await docker.containers.create({
          Image: nodeImage,
          Cmd: [
            'node',
            '--input-type=module',
            '--eval',
            await bundled(`
              import { aborted } from 'node:util';
              import { Shutdown } from '@zukhruf/shutdown';

              using shutdown = new Shutdown();
              await using resource = {
                async [Symbol.asyncDispose]() {
                  ${cleanupCode}
                },
              };
              const work = setInterval(() => {}, 1_000);
              console.log(\`pid \${process.pid}\`);
              console.log('ready');
              await aborted(shutdown.signal, work);
              clearInterval(work);
            `),
          ],
        });
        // A program that does not end must not keep its container: the
        // cancel rejects the reads, and the disposal removes the container.
        const output = await container.attach({ signal: t.signal });
        await container.start();
        const chunks = output[Symbol.asyncIterator]();
        const decoder = new TextDecoder();
        const stdout: string[] = [];
        const read = async (until?: string) => {
          for (
            let next = await chunks.next();
            !next.done;
            next = await chunks.next()
          ) {
            if (next.value.stream === 'stdout') {
              stdout.push(decoder.decode(next.value.data));
            }
            if (until !== undefined && stdout.join('').includes(until)) {
              return;
            }
          }
        };
        await read('ready\n');

        // Act
        await container.kill(stopRequest);
        await read();

        // Assert
        assert.equal(await output.exitCode, exitCode);
        assert.equal(
          stdout.join(''),
          cleanup === 'ends'
            ? 'pid 1\nready\ncleanup ran\n'
            : 'pid 1\nready\ncleanup started\n',
        );
      },
    ),
  );

  test('SIGQUIT keeps its default action: the process ends at once, with no abort and no cleanup', async (t) => {
    // Arrange
    await using program = await run(
      t.signal,
      `
        import { aborted } from 'node:util';
        import { Shutdown } from '@zukhruf/shutdown';

        using shutdown = new Shutdown();
        await using resource = {
          async [Symbol.asyncDispose]() {
            console.log('cleanup ran');
          },
        };
        const work = setInterval(() => {}, 1_000);
        console.log('ready');
        await aborted(shutdown.signal, work);
        console.log('aborted');
      `,
    );
    await program.wrote('ready');

    // Act
    program.send('SIGQUIT');
    const { end, stdout } = await program.ended();

    // Assert
    assert.deepEqual(end, { signal: 'SIGQUIT' });
    assert.deepEqual(stdout, ['ready']);
  });

  test('a termination signal during the start, before the work takes the signal, still stops the work and ends the process by that signal', async (t) => {
    // Arrange
    await using program = await run(
      t.signal,
      `
        import { once } from 'node:events';
        import { createInterface } from 'node:readline';
        import { Shutdown } from '@zukhruf/shutdown';

        using shutdown = new Shutdown();
        await using resource = {
          async [Symbol.asyncDispose]() {
            console.log('cleanup ran');
          },
        };
        process.once('SIGTERM', () => console.log('the signal came'));
        console.log('ready');
        // A start that does not read the signal. It ends when the test writes
        // a line, after the signal came.
        const input = createInterface({ input: process.stdin });
        await once(input, 'line');
        input.close();
        process.stdin.destroy();
        console.log(\`the work gets an aborted signal: \${shutdown.signal.aborted}\`);
      `,
    );
    await program.wrote('ready');
    program.send('SIGTERM');
    await program.wrote('the signal came');

    // Act
    program.write('go');
    const { end, stdout } = await program.ended();

    // Assert
    assert.deepEqual(end, { signal: 'SIGTERM' });
    assert.deepEqual(stdout, [
      'ready',
      'the signal came',
      'the work gets an aborted signal: true',
      'cleanup ran',
    ]);
  });
});
