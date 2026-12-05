'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {attachmentDestinationProblem, assertOrdinaryFileTarget} = require('../src/pkm-suite/attachment-location.cjs');

const app = setting => ({vault:{getConfig:()=>setting}});

test('Only dedicated attachment destinations reject ordinary files', () => {
  for (const setting of ['', '/', '.', './', undefined]) {
    assert.equal(attachmentDestinationProblem(app(setting),'Notes/file.pdf'),null);
  }
  assert(attachmentDestinationProblem(app('Media/Assets'),'Media/Assets/file.pdf'));
  assert(attachmentDestinationProblem(app('Media/Assets'),'media/assets/Sub/file.pdf'));
  assert.equal(attachmentDestinationProblem(app('Media/Assets'),'Archive/Media/Assets/file.pdf'),null);
  assert.equal(attachmentDestinationProblem(app('Media/Assets'),'Media/Assets-old/file.pdf'),null);
  assert(attachmentDestinationProblem(app('./_assets'),'Project/_assets/image.pdf'));
  assert(attachmentDestinationProblem(app('./Media/Assets'),'Project/Media/Assets/Sub/file.pdf'));
  assert(attachmentDestinationProblem(app('./Media/Assets'),'Media/Assets'));
  assert.equal(attachmentDestinationProblem(app('./Media/Assets'),'Project/Media/Assets-old/file.pdf'),null);
  assert.throws(()=>assertOrdinaryFileTarget(app('./_assets'),'Notes/_assets/file.pdf','Inbox/file.pdf'));
  assert.doesNotThrow(()=>assertOrdinaryFileTarget(app('./_assets'),'Notes/_assets/renamed.pdf','Notes/_assets/file.pdf'));
  assert.throws(()=>assertOrdinaryFileTarget(app('./_assets'),'Renamed/_assets','Project/_assets'));
});
