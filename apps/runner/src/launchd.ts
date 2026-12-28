import { execFile } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { clientPath } from './accounts.ts';

// 로그인할 때 실행기를 띄우고 앱 창을 닫아도 유지하는 LaunchAgent.

const LABEL = 'app.iaser.runner';
const agentPath = () => join(homedir(), 'Library/LaunchAgents', `${LABEL}.plist`);
const domain = () => `gui/${process.getuid!()}`;
const launchctl = (...args: string[]) => promisify(execFile)('/bin/launchctl', args);

const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/**
 * 띄워 둔 실행기를 내린다. bootout은 프로세스가 끝나기 전에 돌아올 수 있고, 그때 bootstrap하면 실패한다. 그래서 launchd가 모르는
 * 서비스라고 답할 때(코드 113)까지 기다린다. launchd는 20초 안에 끝나지 않은 프로세스를 강제로 끝낸다.
 */
async function stop(): Promise<void> {
  const service = `${domain()}/${LABEL}`;
  await launchctl('bootout', service).catch(() => undefined);
  for (let tries = 0; tries < 150; tries += 1) {
    const gone = await launchctl('print', service).then(() => false, (error: { code?: number }) => error.code === 113);
    if (gone) return;
    await sleep(200);
  }
  throw new Error('STILL_RUNNING');
}

/** 등록이 끝나 스스로 멈춘 것(종료 코드 0)은 다시 띄우지 않고, 비정상 종료만 다시 띄운다. */
export const plist = ({ node, main, root, path }: { node: string; main: string; root: string; path: string }) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${escape(node)}</string><string>${escape(main)}</string><string>run</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${escape(path)}</string></dict>
  <key>WorkingDirectory</key><string>${escape(root)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>${escape(join(root, 'runner.log'))}</string>
  <key>StandardErrorPath</key><string>${escape(join(root, 'runner.log'))}</string>
</dict>
</plist>
`;

export async function install(root: string, main: string): Promise<void> {
  const file = agentPath();
  await mkdir(dirname(file), { recursive: true });
  await stop();
  await writeFile(file, plist({ node: process.execPath, main, root, path: clientPath(process.env.PATH) }), { mode: 0o600 });
  await launchctl('bootstrap', domain(), file);
}

export async function uninstall(): Promise<void> {
  await stop();
  await rm(agentPath(), { force: true });
}
