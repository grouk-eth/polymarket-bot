// Entry point used by the droplet's systemd service (node server.js).
// BOT=polymarket runs the retired Polymarket paper bot; the default is the forex desk.
'use strict';
require(process.env.BOT === 'polymarket' ? './polymarket/server.js' : './forex/server.js');
