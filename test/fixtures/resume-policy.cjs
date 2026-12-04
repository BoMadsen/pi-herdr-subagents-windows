const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { appendFileSync, writeFileSync } = require('node:fs');

// hc's subcommands are tiny Node entry points. Run the exact shell argv supplied
// by the backend, but give its terminal a different policy from the coordinator.
function dispatch(command, args) {
  const log = process.env.POLICY_LOG;
  switch (command) {
    case 'run': {
      const address = randomUUID();
      const start = args.findIndex(arg => ['bash', 'powershell.exe'].includes(arg));
      if (start < 0) throw new Error(`Unknown hc run launcher: ${JSON.stringify(args)}`);
      appendFileSync(`${log}.runs`, `${address}\n`);
      const output = execFileSync(args[start], args.slice(start + 1), {
        cwd: args[args.indexOf('--cwd') + 1], encoding: 'utf8',
        env: { ...process.env, HC_TERMINAL_ID: address, PI_DENY_TOOLS: 'fixture_terminal_only' },
      });
      if (output.trim() !== '__SUBAGENT_DONE_0__') throw new Error(`Unexpected launcher output: ${output}`);
      console.log(JSON.stringify({ address, state: 'live' }));
      break;
    }
    case 'get': console.log(JSON.stringify({ address: args[0], state: 'finished' })); break;
    case 'ls': console.log('[]'); break;
    case 'rm': break;
    case 'pi': {
      const session = process.env.PI_SUBAGENT_SESSION;
      if (!args.includes('--session') || args[args.indexOf('--session') + 1] !== session) {
        throw new Error('Pi --session and PI_SUBAGENT_SESSION must agree');
      }
      const row = { session, denied: (process.env.PI_DENY_TOOLS || '').split(',').filter(Boolean).sort(),
        allowed: args.includes('--tools') ? args[args.indexOf('--tools') + 1] : 'default' };
      appendFileSync(log, `${JSON.stringify(row)}\n`);
      writeFileSync(process.env.PI_SUBAGENT_EXIT_FILE, JSON.stringify({ type: 'done' }));
      break;
    }
    default: throw new Error(`Unknown fixture command: ${command}`);
  }
}

if (require.main === module) dispatch(process.argv[2], process.argv.slice(3));
module.exports = dispatch;
