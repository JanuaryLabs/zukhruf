/**
 * What the tests, the type check and the server write beside the source. In
 * the build context, each run would make the next image build start again at
 * `COPY . .` (#9894).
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
