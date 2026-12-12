/**
 * Set the shared secrets that authenticate the feature-phone channels:
 *   npm run channel-secrets                       # set a generated secret on any channel that has none
 *   npm run channel-secrets -- --rotate           # replace the secrets that are already set as well
 *   npm run channel-secrets -- --ussd <value>     # set a specific value (e.g. one the aggregator issued)
 *   npm run channel-secrets -- --sms <value>
 *   npm run channel-secrets -- --show             # print the callback URLs without changing anything
 * (root of the API workspace, runs inside the API container on a deployed host) or `npx tsx src/channelSecrets.ts`.
 *
 * Why this exists. USSD and inbound SMS both ship enabled, and until the December 2026 review an unset secret meant
 * "do not check" — so a fresh installation answered both channels for anyone who could reach the port, while the
 * caller chose which phone number it claimed to be. They now refuse every request until a secret is configured,
 * which closes that hole and leaves a channel that is switched on and silent. This is how an operator ends that
 * state in one command, on the host, without a secret ever passing through a browser or a chat window.
 *
 * The secret is printed once, here, and never again: the console shows only that one is set. It is not written to
 * the event log, the audit trail or any file. Give it to the aggregator and keep a copy where you keep the rest of
 * your credentials.
 */
import { randomBytes } from 'node:crypto';
import { bootstrap } from './app';
import { config } from './config';
import { getChannelSettings, setSetting } from './services/settings';
import { recordEvent } from './services/events';

type Channel = 'ussd' | 'sms';

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 0) out[a.slice(2, eq)] = a.slice(eq + 1);
    else if (argv[i + 1] && !argv[i + 1].startsWith('--')) out[a.slice(2)] = argv[++i];
    else out[a.slice(2)] = 'true';
  }
  return out;
}

/** 32 bytes of randomness, hex. Long enough that guessing is not a strategy, short enough to paste into a form. */
const generate = () => randomBytes(32).toString('hex');

/** Where the aggregator posts, with the secret in the query string — the form most of them can configure. */
const callbackUrl = (channel: Channel, secret: string) => `${config.apiUrl}${channel === 'ussd' ? '/api/ussd' : '/api/sms/inbound'}?secret=${encodeURIComponent(secret)}`;

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: npm run channel-secrets [-- --rotate] [-- --ussd <value>] [-- --sms <value>] [-- --show]');
    return;
  }
  bootstrap();
  const current = getChannelSettings();
  const rotate = args.rotate === 'true';

  if (args.show === 'true') {
    for (const channel of ['ussd', 'sms'] as Channel[]) {
      const c = current[channel];
      console.log(`${channel.toUpperCase()}: ${c.enabled ? 'enabled' : 'disabled'}, secret ${c.secret ? 'set' : 'NOT SET (the channel refuses all traffic)'}`);
      if (c.secret) console.log(`  callback: ${callbackUrl(channel, c.secret)}`);
    }
    return;
  }

  const chosen: Record<Channel, string | null> = { ussd: null, sms: null };
  const skipped: string[] = [];
  for (const channel of ['ussd', 'sms'] as Channel[]) {
    const explicit = args[channel];
    const existing = current[channel].secret;
    if (explicit && explicit !== 'true') chosen[channel] = explicit;
    else if (!existing || rotate) chosen[channel] = generate();
    else skipped.push(channel);
  }

  if (!chosen.ussd && !chosen.sms) {
    console.log('Both channels already have a secret. Nothing changed.');
    console.log('Pass --rotate to replace them, or --show to print the callback URLs again.');
    return;
  }

  // Written exactly the way the console writes it, so the two paths cannot drift apart.
  const next = {
    ussd: { ...current.ussd, secret: chosen.ussd ?? current.ussd.secret },
    sms: { ...current.sms, secret: chosen.sms ?? current.sms.secret },
    lite: { ...current.lite },
  };
  setSetting('channels', next);
  // The event records that the secrets changed and for which channels. Not their values: this log is readable by
  // every administrator and is exported in reports.
  recordEvent('admin', 'channels', 'channels.secret.set', { type: 'system' }, { channels: (Object.keys(chosen) as Channel[]).filter((c) => chosen[c]), rotated: rotate, via: 'channel-secrets CLI' });

  console.log('');
  console.log('Channel secrets set. Printed once — they cannot be read back out of the console.');
  console.log('');
  for (const channel of ['ussd', 'sms'] as Channel[]) {
    const secret = chosen[channel];
    if (!secret) continue;
    const label = channel === 'ussd' ? 'USSD' : 'Inbound SMS';
    console.log(`${label}`);
    console.log(`  secret:   ${secret}`);
    console.log(`  callback: ${callbackUrl(channel, secret)}`);
    console.log(`  header:   X-Channel-Secret: ${secret}   (if your aggregator can set headers, prefer this — a URL is logged by more things than a header)`);
    if (!next[channel].enabled) console.log(`  note:     this channel is currently switched off, so nothing will reach it until it is enabled in Console › Channels`);
    console.log('');
  }
  if (skipped.length) console.log(`Left alone (already set): ${skipped.join(', ')}. Pass --rotate to replace them.`);
  console.log('Next: paste the callback URL (or the header) into the aggregator’s dashboard. Until you do, the channel');
  console.log('will refuse its traffic — which is the point: before this, it accepted anyone’s.');
}

main();
