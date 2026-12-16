'use strict';

// Creates the output folder for the packaged extension.
//
// The folder is removed first when something else is in the way: the
// packager writes a file named "dist" when the folder does not exist yet,
// and that file would stop the folder from being created afterwards.
const fs = require('fs');
const path = require('path');

const target = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(__dirname, '..', 'dist');

try {
  if (!fs.lstatSync(target).isDirectory()) fs.unlinkSync(target);
} catch {
  // Nothing is in the way yet.
}

fs.mkdirSync(target, { recursive: true });
