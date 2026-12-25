const fs = require('node:fs');
const path = require('node:path');

const root = process.env.LANE_TESTS_ROOT;

function runEnded() {
  try {
    process.kill(JSON.parse(fs.readFileSync(path.join(root, '.owner'), 'utf8')).pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ESRCH';
  }
}

if (root) {
  setInterval(() => {
    if (runEnded()) process.exit();
  }, 1000).unref();
}
