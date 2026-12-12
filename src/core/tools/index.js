'use strict';

const { runCommand, backgroundProcess } = require('./shell');
const { readFile, writeFile, editFile, listFiles, searchFiles } = require('./files');
const { webFetch } = require('./web');
const { browserTools } = require('./browser');
const { askUser } = require('./ask');

const ALL_TOOLS = [runCommand, backgroundProcess, readFile, writeFile, editFile, listFiles, searchFiles, webFetch, askUser, ...browserTools];
const BY_NAME = new Map(ALL_TOOLS.map((t) => [t.name, t]));

function getTools(settings = {}) {
  return ALL_TOOLS.filter((t) => settings.browserEnabled !== false || !t.name.startsWith('browser_'));
}

function getTool(name) {
  return BY_NAME.get(name) || null;
}

function toOpenAiSchema(tool) {
  return { type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } };
}

function safeSummary(tool, args) {
  try {
    return tool.summarize ? tool.summarize(args) : '';
  } catch {
    return '';
  }
}

module.exports = { ALL_TOOLS, getTools, getTool, toOpenAiSchema, safeSummary };
