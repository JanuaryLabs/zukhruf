/**
 * What the tests, the type check and a FileSink of @zukhruf/evlog write beside
 * the source. In the build context, each run would make the next image build
 * start again at `COPY . .` (#9894). node-app wrote a FileSink up to 0.8.840, so
 * its log files can still be in .evlog.
 */
export const toolOutput = `**/test-results.xml
**/test-cpu.jsonl
**/.evlog
**/*.tsbuildinfo
`;

export const dockerignore = `.git
.nx
node_modules
**/node_modules
**/dist
**/out-tsc
**/coverage
**/.env
**/.env.*
**/.sdk-it/src
**/.sdk-it/dist
**/.sdk-it/.project-hash
${toolOutput}`;
