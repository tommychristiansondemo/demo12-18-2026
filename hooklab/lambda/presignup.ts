// Demo environment: auto-confirm every sign-up (no email/phone verification).
export const handler = async (event: any) => {
  event.response.autoConfirmUser = true;
  return event;
};
