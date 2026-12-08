"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.historicalImagePlaceholder = void 0;
exports.projectImageHistory = projectImageHistory;
const HISTORICAL_IMAGE_PLACEHOLDER = '[Historical image omitted from provider request.]';
function isActualUserTurn(message) {
    return message.role === 'user' && !message.parts.some((part) => part.type === 'toolResult');
}
function stripHistoricalImagePart(part) {
    if (part.type === 'imageData') {
        return { type: 'text', text: HISTORICAL_IMAGE_PLACEHOLDER };
    }
    if (part.type !== 'toolResult' || (!('imageData' in part) && !('imageMimeType' in part))) {
        return part;
    }
    const { imageData: _imageData, imageMimeType: _imageMimeType, ...withoutImage } = part;
    return withoutImage;
}
/**
 * Build the image-bearing history sent to a provider without changing the
 * lossless in-memory transcript. A user turn includes its assistant/tool
 * follow-up messages, whose role is also `user` for tool results.
 *
 * `keepLastUserTurns=0` is the explicit opt-out and retains every image.
 */
function projectImageHistory(messages, keepLastUserTurns = 1) {
    const keep = Math.floor(Number(keepLastUserTurns));
    if (!Number.isFinite(keep) || keep <= 0 || messages.length === 0)
        return messages;
    const userTurnStarts = [];
    for (let index = 0; index < messages.length; index++) {
        if (isActualUserTurn(messages[index]))
            userTurnStarts.push(index);
    }
    const keepFrom = userTurnStarts.length >= keep
        ? userTurnStarts[userTurnStarts.length - keep]
        : userTurnStarts.length > 0 ? userTurnStarts[0] : messages.length;
    let changed = false;
    const projected = messages.map((message, index) => {
        if (index >= keepFrom)
            return message;
        let messageChanged = false;
        const parts = message.parts.map((part) => {
            const next = stripHistoricalImagePart(part);
            if (next !== part)
                messageChanged = true;
            return next;
        });
        if (!messageChanged)
            return message;
        changed = true;
        return { ...message, parts };
    });
    return changed ? projected : messages;
}
exports.historicalImagePlaceholder = HISTORICAL_IMAGE_PLACEHOLDER;
//# sourceMappingURL=ImageHistory.js.map