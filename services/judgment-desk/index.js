'use strict';
/** Judgment desk (JUDGMENT_DESK_PLAYBOOK_RESPONSE_V1 FREEZE_1 0fbcbc0f + NOTE_1 47af057a). Read-only. Default OFF. Nothing in the platform loads this package. */
module.exports = {
  ...require('./desk'),
  ...require('./config'),
  ...require('./factpack'),
  ...require('./level'),
  ...require('./guard'),
  ...require('./archive'),
  ...require('./input-source-check'),
  ...require('./posmgmt-config'),
};
