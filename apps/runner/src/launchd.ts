import { execFile } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

// 로그인할 때 실행기를 띄우고 앱 창을 닫아도 유지하는 LaunchAgent.

const LABEL = 'app.iaser.runner';
const agentPath = () => join(homedir(), 'Library/LaunchAgents', `${LABEL}.plist`);
const domain = () => `gui/${process.getuid!()}`;
const launchctl = (...args: string[]) => promisify(execFile)('/bin/launchctl', args);

const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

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
  // 다시 설치하면 먼저 내린다. 올라가 있지 않으면 실패하는데 그대로 진행한다.
  await launchctl('bootout', `${domain()}/${LABEL}`).catch(() => undefined);
  await writeFile(file, plist({ node: process.execPath, main, root, path: process.env.PATH ?? '' }), { mode: 0o600 });
  await launchctl('bootstrap', domain(), file);
}

export async function uninstall(): Promise<void> {
  await launchctl('bootout', `${domain()}/${LABEL}`).catch(() => undefined);
  await rm(agentPath(), { force: true });
}
