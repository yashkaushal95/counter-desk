"use strict";
// Adds a new version to the gh-pages branch, which GitHub Pages serves,
// holding exactly what is in dist/. Earlier versions stay in its history, so
// a bad one can be undone.
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const env = { ...process.env, GIT_INDEX_FILE: path.join(os.tmpdir(), `desk-pages-${process.pid}`) };
const git = (...args) => execFileSync("git", args, { cwd: path.join(__dirname, ".."), env, encoding: "utf8" }).trim();

git("--work-tree=demo/dist", "add", "--all", "--force", ".");
git("fetch", "--quiet", "origin", "gh-pages");
const message = `Publish the site, built from ${git("rev-parse", "--short", "HEAD")}`;
const commit = git("commit-tree", git("write-tree"), "-p", git("rev-parse", "FETCH_HEAD"), "-m", message);
git("push", "--quiet", "origin", `${commit}:refs/heads/gh-pages`);
console.log("published:", git("ls-tree", "-r", "--name-only", commit).split("\n").join(", "));
