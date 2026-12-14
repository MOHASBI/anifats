'use strict';
const locale = require('./locale.json');
const { getLanguage } = require('./i18n');
const CREDIT = typeof locale.credit === 'string' ? locale.credit : '';
const CREDITS = locale.credits || {};
function drawCredit(canvas, x, baseline) {
    const credit = CREDIT || (Object.prototype.hasOwnProperty.call(CREDITS, getLanguage()) ? String(CREDITS[getLanguage()]) : '');
    if (!credit) return;
    canvas.text(credit, x, baseline, 12, '#ffffff40', { align: 'right', font: 'label' });
}
module.exports = { CREDIT, drawCredit };
