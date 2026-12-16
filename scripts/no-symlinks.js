'use strict';

// Loaded before the test runner, it makes creating a symbolic link fail.
// That is what happens on a Windows host without developer mode, so the
// cases that skip there can be exercised on any machine.
const fs = require('fs');

fs.symlinkSync = function symlinkSyncUnavailable() {
  const error = new Error('EPERM: operation not permitted, symlink');
  error.code = 'EPERM';
  throw error;
};
