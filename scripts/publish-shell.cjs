/* ============================================================
   外壳发布：校验 electron-builder 产物，生成 shell.json 与 Release 正文
   默认（prepare）：只落 out/，供 CI 的 softprops/action-gh-release 上传
   --upload：本机直连 GitHub API 建 Release 并上传（备选路径，需 GITHUB_TOKEN）
   --dry-run：不要求 latest.yml 存在，只打印将要发布的内容

   Release 资产（固定 tag = shell-v<版本>）：
     Xcong-Shoucangce-Setup.exe      固定名，releases/latest/download 永远指最新
                                     （GitHub 会把资产名里的非 ASCII 字符直接删掉，
                                      实测「小葱」会被剥成「-probe.txt」，故用 ASCII 名）
     Xcong-Shoucangce-Setup.exe.blockmap   差分更新用（electron-builder 生成，可缺）
     latest.yml                electron-updater 的更新描述
     shell.json                版本/日期/大小/sha256/改版要点（固定名）
   用法：node scripts/publish-shell.cjs [--upload|--dry-run]
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const gh = require('./gh.cjs');

const ROOT = path.join(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));
const DRY = process.argv.includes('--dry-run');
const UPLOAD = process.argv.includes('--upload');

const RELEASE_DIR = path.join(ROOT, 'release');
const OUT_DIR = path.join(ROOT, 'out');
const TAG = 'shell-v' + pkg.version;

function sha256(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', d => h.update(d))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject);
  });
}

/** latest.yml 里有一行 `version: 1.0.0`，用来防「包与清单版本不一致」 */
function ymlVersion(file) {
  const m = fs.readFileSync(file, 'utf8').match(/^version:\s*['"]?([^'"\s]+)['"]?\s*$/m);
  return m ? m[1] : '';
}

(async () => {
  if (process.env.GITHUB_REF_NAME && /^shell-v/.test(process.env.GITHUB_REF_NAME) && process.env.GITHUB_REF_NAME !== TAG) {
    throw new Error('tag ' + process.env.GITHUB_REF_NAME + ' 与 package.json 版本 ' + pkg.version + ' 不一致（应为 ' + TAG + '）');
  }

  const setup = path.join(RELEASE_DIR, gh.SETUP_NAME);
  if (!fs.existsSync(setup)) {
    const have = fs.existsSync(RELEASE_DIR)
      ? fs.readdirSync(RELEASE_DIR).filter(f => /\.exe$/i.test(f) && !/uninstall/i.test(f))
      : [];
    throw new Error('release/ 下没有固定名安装包「' + gh.SETUP_NAME + '」（现有：' + (have.join('、') || '空') +
      '）。检查 package.json 的 build.win.artifactName，再运行 npm run dist');
  }

  const latestYml = path.join(RELEASE_DIR, 'latest.yml');
  const blockmap = path.join(RELEASE_DIR, gh.SETUP_NAME + '.blockmap');
  if (!fs.existsSync(latestYml)) {
    const msg = '缺少 release/latest.yml：electron-builder 未生成更新描述（检查 build.publish 是否为 github）';
    if (!DRY) throw new Error(msg);
    console.warn('警告：' + msg + '（dry-run 继续）');
  } else {
    const v = ymlVersion(latestYml);
    if (v && v !== pkg.version) {
      throw new Error('latest.yml 里的版本 ' + v + ' 与 package.json ' + pkg.version + ' 不一致，先重新打包');
    }
    /* 防御：electron-builder 在 Windows 上对非 ASCII artifactName 可能写歪 path，
       与真实资产名不一致会让 electron-updater 404。这里统一改回固定资产名。 */
    let yml = fs.readFileSync(latestYml, 'utf8');
    const declared = (yml.match(/^path:\s*(.+)$/m) || [])[1];
    const clean = declared ? declared.trim().replace(/^['"]|['"]$/g, '') : '';
    if (clean && clean !== gh.SETUP_NAME) {
      yml = yml.split(clean).join(gh.SETUP_NAME);
      fs.writeFileSync(latestYml, yml);
      console.warn('已改写 latest.yml 资产名：' + clean + ' → ' + gh.SETUP_NAME);
    }
  }

  const size = fs.statSync(setup).size;
  const hash = await sha256(setup);

  let notes = [];
  const notesFile = path.join(ROOT, 'build', 'shell-notes.json');
  if (fs.existsSync(notesFile)) {
    const all = JSON.parse(fs.readFileSync(notesFile, 'utf8'));
    notes = all[pkg.version] || [];
  }
  if (!notes.length) console.warn('警告：build/shell-notes.json 里没有 ' + pkg.version + ' 的改版要点');

  const info = gh.peekRepo();
  const manifest = {
    version: pkg.version,
    date: new Date().toISOString().slice(0, 10),
    size,
    sha256: hash,
    url: gh.latestDownloadUrl(info.slug, gh.SETUP_NAME),
    tag: TAG,
    notes
  };
  const notesMd = '# 小葱收藏册 ' + pkg.version + '\n\n' + (notes.length
    ? notes.map(n => '- ' + n).join('\n')
    : '（本版无改版要点）') + '\n';

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'shell.json'), JSON.stringify(manifest, null, 2) + '\n');
  fs.writeFileSync(path.join(OUT_DIR, 'release-notes.md'), notesMd);
  require('./check-secrets.cjs').assertClean(
    [path.join(OUT_DIR, 'shell.json'), path.join(OUT_DIR, 'release-notes.md'), notesFile],
    '外壳发布物'
  );

  console.log('版本   ' + pkg.version + '（tag ' + TAG + '）');
  console.log('安装包 ' + gh.SETUP_NAME + '  ' + (size / 1024 / 1024).toFixed(1) + ' MB');
  console.log('sha256 ' + hash);
  console.log('直链   ' + manifest.url);
  console.log('附带   latest.yml' + (fs.existsSync(latestYml) ? '' : '（缺失）') +
    '、shell.json' + (fs.existsSync(blockmap) ? '、blockmap' : ''));
  console.log('清单   ' + JSON.stringify(manifest, null, 2));

  const files = [
    { file: setup, name: gh.SETUP_NAME, type: 'application/vnd.microsoft.portable-executable' },
    { file: path.join(OUT_DIR, 'shell.json'), name: 'shell.json', type: 'application/json; charset=utf-8' }
  ];
  if (fs.existsSync(latestYml)) files.push({ file: latestYml, name: 'latest.yml', type: 'text/yaml; charset=utf-8' });
  if (fs.existsSync(blockmap)) files.push({ file: blockmap, name: gh.SETUP_NAME + '.blockmap', type: 'application/octet-stream' });

  if (DRY) {
    console.log('\n[dry-run] 未连接 GitHub；CI 由 softprops/action-gh-release 上传上述资产。');
    return;
  }

  if (!UPLOAD) {
    console.log('\n[prepare] 已写入 out/shell.json 与 out/release-notes.md，等待 Release 上传。');
    return;
  }

  const release = await gh.ensureRelease(TAG, {
    name: '小葱收藏册 ' + pkg.version,
    body: notesMd,
    prerelease: false
  });
  for (const f of files) {
    await gh.deleteAsset(release, f.name);
    await gh.uploadAsset(release, f.file, f.name, f.type);
    console.log('已上传 ' + f.name);
  }
  console.log('Release：' + release.html_url);
})().catch(e => {
  console.error('发布外壳失败：' + (e && e.message || e));
  process.exit(1);
});
