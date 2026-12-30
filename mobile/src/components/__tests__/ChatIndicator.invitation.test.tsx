import React from 'react';
import { render, screen } from '@testing-library/react-native';
import { ChatIndicator } from '../ChatIndicator';
import { deriveIndicators, type SessionIndicatorData } from '../../utils/chatListSelector';

/** The invitation lines a participant reads in their timeline, in order. */
async function invitationLines(data: SessionIndicatorData): Promise<string[]> {
  await render(
    <>
      {deriveIndicators(data).map((i) => (
        <ChatIndicator key={i.id} type={i.indicatorType} metadata={i.metadata} testID="line" />
      ))}
    </>
  );
  return screen.queryAllByText(/invitation/i).map((node) => String(node.props.children));
}

const readyAt = '2026-12-29T19:01:14.627Z';
const acceptedAt = '2026-12-29T19:01:49.186Z';

describe('invitation status in the timeline', () => {
  it('tells the inviter it is ready while nobody has accepted (we cannot know it was sent)', async () => {
    expect(
      await invitationLines({ isInviter: true, partnerName: 'Eloy', invitation: { messageConfirmedAt: readyAt } })
    ).toEqual(['Invitation Ready']);
  });

  it('tells the inviter it was sent and who accepted, once accepted', async () => {
    expect(
      await invitationLines({
        isInviter: true,
        partnerName: 'Eloy',
        invitation: { messageConfirmedAt: readyAt, acceptedAt },
      })
    ).toEqual(['Invitation Sent', 'Eloy accepted your invitation']);
  });

  it('tells the invitee only that they accepted', async () => {
    expect(
      await invitationLines({
        isInviter: false,
        partnerName: 'Ada',
        invitation: { messageConfirmedAt: readyAt, acceptedAt },
      })
    ).toEqual(['Accepted Invitation']);
  });
});
