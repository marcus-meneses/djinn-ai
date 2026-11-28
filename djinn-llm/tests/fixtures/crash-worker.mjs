import { crashRuntime } from './crash-runtime.mjs';

const [directory, scenario] = process.argv.slice(2);
const { agent } = crashRuntime(directory, scenario, async context => {
  process.send({ type: 'checkpoint', ...context });
  // Keep the operation in flight until the parent kills this process.
  await new Promise(() => { setInterval(() => {}, 1000); });
});
try {
  const result = await agent.interact({ input: 'begin' });
  if (scenario.startsWith('undo-')) await agent.interact({ input: 'interrupt', token: result.token });
  process.send({ type: 'unexpected-completion' });
} catch (error) {
  process.send({ type: 'worker-error', code: error.code ?? 'UNEXPECTED_ERROR' });
}
