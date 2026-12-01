// Système de fichiers en mémoire pour Go/WASM dans le navigateur.
// Le code Go utilise os.ReadFile / os.OpenFile sur des chemins relatifs
// (assets/, maps/, stats/) : ce shim remplace globalThis.fs avant que
// wasm_exec.js ne le définisse, et les fichiers sont préchargés via fetch.
(() => {
  const files = new Map(); // chemin -> Uint8Array
  const dirs = new Set([""]);
  const fds = new Map();
  let nextFd = 100;

  const C = { O_WRONLY: 1, O_RDWR: 2, O_CREAT: 64, O_EXCL: 128, O_TRUNC: 512, O_APPEND: 1024, O_DIRECTORY: 65536 };
  const fail = (code) => { const e = new Error(code); e.code = code; return e; };
  const norm = (p) => {
    const out = [];
    for (const s of String(p).split("/")) {
      if (!s || s === ".") continue;
      if (s === "..") out.pop(); else out.push(s);
    }
    return out.join("/");
  };
  const parent = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
  const addParents = (p) => { for (let d = parent(p); ; d = parent(d)) { dirs.add(d); if (!d) break; } };
  const stat = (isDir, size) => {
    const t = Math.floor(Date.now());
    return {
      dev: 0, ino: 0, mode: isDir ? 0o40755 : 0o100644, nlink: 1, uid: 0, gid: 0, rdev: 0,
      size, blksize: 4096, blocks: Math.ceil(size / 512), atimeMs: t, mtimeMs: t, ctimeMs: t,
      isDirectory: () => isDir,
    };
  };
  const statPath = (path) => {
    const p = norm(path);
    if (dirs.has(p)) return stat(true, 0);
    if (files.has(p)) return stat(false, files.get(p).length);
    throw fail("ENOENT");
  };

  // stdout / stderr -> console
  const decoder = new TextDecoder("utf-8");
  const outBuf = { 1: "", 2: "" };
  const writeConsole = (fd, buf) => {
    outBuf[fd] += decoder.decode(buf);
    const nl = outBuf[fd].lastIndexOf("\n");
    if (nl !== -1) {
      (fd === 2 ? console.warn : console.log)(outBuf[fd].substring(0, nl));
      outBuf[fd] = outBuf[fd].substring(nl + 1);
    }
    return buf.length;
  };

  const ok = (cb, fn) => { try { cb(null, fn()); } catch (e) { cb(e); } };
  const noop = (cb) => cb(null);

  globalThis.fs = {
    constants: C,

    // API utilisée pour le préchargement
    __put(path, data) { const p = norm(path); files.set(p, data); addParents(p); },
    __get(path) { return files.get(norm(path)); },
    __list() { return [...files.keys()]; },

    writeSync(fd, buf) {
      if (fd === 1 || fd === 2) return writeConsole(fd, buf);
      throw fail("EBADF");
    },

    open(path, flags, mode, cb) {
      ok(cb, () => {
        const p = norm(path);
        if (dirs.has(p)) {
          if (flags & (C.O_WRONLY | C.O_RDWR)) throw fail("EISDIR");
        } else if (!files.has(p)) {
          if (!(flags & C.O_CREAT)) throw fail("ENOENT");
          if (!dirs.has(parent(p))) throw fail("ENOENT");
          files.set(p, new Uint8Array(0));
        } else {
          if ((flags & C.O_CREAT) && (flags & C.O_EXCL)) throw fail("EEXIST");
          if (flags & C.O_TRUNC) files.set(p, new Uint8Array(0));
        }
        const fd = nextFd++;
        fds.set(fd, { path: p, pos: 0, append: !!(flags & C.O_APPEND), dir: dirs.has(p) });
        return fd;
      });
    },
    close(fd, cb) { fds.delete(fd); cb(null); },
    fstat(fd, cb) {
      ok(cb, () => {
        const f = fds.get(fd);
        if (!f) throw fail("EBADF");
        return f.dir ? stat(true, 0) : stat(false, files.get(f.path).length);
      });
    },
    stat(path, cb) { ok(cb, () => statPath(path)); },
    lstat(path, cb) { ok(cb, () => statPath(path)); },
    read(fd, buffer, offset, length, position, cb) {
      ok(cb, () => {
        const f = fds.get(fd);
        if (!f) throw fail("EBADF");
        if (f.dir) throw fail("EISDIR");
        const data = files.get(f.path);
        const start = position === null ? f.pos : position;
        const chunk = data.subarray(start, Math.min(start + length, data.length));
        buffer.set(chunk, offset);
        if (position === null) f.pos += chunk.length;
        return chunk.length;
      });
    },
    write(fd, buffer, offset, length, position, cb) {
      ok(cb, () => {
        const src = buffer.subarray(offset, offset + length);
        if (fd === 1 || fd === 2) return writeConsole(fd, src);
        const f = fds.get(fd);
        if (!f) throw fail("EBADF");
        let data = files.get(f.path);
        const start = position !== null ? position : f.append ? data.length : f.pos;
        if (start + length > data.length) {
          const grown = new Uint8Array(start + length);
          grown.set(data);
          data = grown;
          files.set(f.path, data);
        }
        data.set(src, start);
        if (position === null) f.pos = start + length;
        return length;
      });
    },
    readdir(path, cb) {
      ok(cb, () => {
        const p = norm(path);
        if (!dirs.has(p)) throw fail("ENOENT");
        const prefix = p ? p + "/" : "";
        const names = new Set();
        for (const k of [...files.keys(), ...dirs]) {
          if (k && k.startsWith(prefix) && k !== p) names.add(k.slice(prefix.length).split("/")[0]);
        }
        return [...names];
      });
    },
    mkdir(path, perm, cb) {
      ok(cb, () => {
        const p = norm(path);
        if (dirs.has(p) || files.has(p)) throw fail("EEXIST");
        if (!dirs.has(parent(p))) throw fail("ENOENT");
        dirs.add(p);
      });
    },
    unlink(path, cb) { ok(cb, () => { if (!files.delete(norm(path))) throw fail("ENOENT"); }); },
    rmdir(path, cb) { ok(cb, () => { if (!dirs.delete(norm(path))) throw fail("ENOENT"); }); },
    rename(from, to, cb) {
      ok(cb, () => {
        const a = norm(from), b = norm(to);
        if (!files.has(a)) throw fail("ENOENT");
        files.set(b, files.get(a)); files.delete(a); addParents(b);
      });
    },
    ftruncate(fd, length, cb) {
      ok(cb, () => {
        const f = fds.get(fd);
        if (!f) throw fail("EBADF");
        const d = new Uint8Array(length);
        d.set(files.get(f.path).subarray(0, length));
        files.set(f.path, d);
      });
    },
    truncate(path, length, cb) {
      ok(cb, () => {
        const p = norm(path);
        if (!files.has(p)) throw fail("ENOENT");
        const d = new Uint8Array(length);
        d.set(files.get(p).subarray(0, length));
        files.set(p, d);
      });
    },
    fsync: (fd, cb) => noop(cb),
    chmod: (p, m, cb) => noop(cb),
    fchmod: (fd, m, cb) => noop(cb),
    chown: (p, u, g, cb) => noop(cb),
    fchown: (fd, u, g, cb) => noop(cb),
    lchown: (p, u, g, cb) => noop(cb),
    utimes: (p, a, m, cb) => noop(cb),
    link: (p, l, cb) => cb(fail("ENOSYS")),
    symlink: (p, l, cb) => cb(fail("ENOSYS")),
    readlink: (p, cb) => cb(fail("ENOSYS")),
  };

  let cwd = "/";
  globalThis.process = {
    getuid: () => -1, getgid: () => -1, geteuid: () => -1, getegid: () => -1,
    getgroups: () => { throw fail("ENOSYS"); },
    pid: -1, ppid: -1,
    umask: () => 0o22,
    cwd: () => cwd,
    chdir: (p) => { cwd = "/" + norm(p); },
  };
})();
