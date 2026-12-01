'use strict';
// Minimal GitHub Actions runner commands, so the action needs no npm package.
// https://docs.github.com/actions/reference/workflow-commands-for-github-actions

const fs = require('node:fs');
const os = require('node:os');

function escapeData(s) {
  return String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

function getInput(name, env) {
  const e = env || process.env;
  const key = `INPUT_${name.replace(/ /g, '_').toUpperCase()}`;
  return (e[key] || '').trim();
}

function getBooleanInput(name, defaultValue, env) {
  const v = getInput(name, env).toLowerCase();
  if (v === '') return defaultValue;
  return v === 'true' || v === 'yes' || v === '1';
}

function appendFileCommand(envName, line, env) {
  const file = (env || process.env)[envName];
  if (!file) return false;
  fs.appendFileSync(file, line + os.EOL);
  return true;
}

// Values must be one line. The action only writes IDs, codes and numbers here.
function oneLine(value) {
  return String(value === undefined || value === null ? '' : value).replace(/[\r\n]+/g, ' ');
}

function setOutput(name, value, env) {
  appendFileCommand('GITHUB_OUTPUT', `${name}=${oneLine(value)}`, env);
}

function saveState(name, value, env) {
  appendFileCommand('GITHUB_STATE', `${name}=${oneLine(value)}`, env);
}

function getState(name, env) {
  return ((env || process.env)[`STATE_${name}`] || '').trim();
}

function setSecret(value) {
  if (value) process.stdout.write(`::add-mask::${escapeData(value)}${os.EOL}`);
}

function info(message) {
  process.stdout.write(`${message}${os.EOL}`);
}

function notice(message) {
  process.stdout.write(`::notice title=ARMO sensor::${escapeData(message)}${os.EOL}`);
}

function warning(message) {
  process.stdout.write(`::warning title=ARMO sensor::${escapeData(message)}${os.EOL}`);
}

function addSummary(markdown, env) {
  return appendFileCommand('GITHUB_STEP_SUMMARY', markdown, env);
}

module.exports = {
  getInput,
  getBooleanInput,
  setOutput,
  saveState,
  getState,
  setSecret,
  info,
  notice,
  warning,
  addSummary,
  escapeData,
};
