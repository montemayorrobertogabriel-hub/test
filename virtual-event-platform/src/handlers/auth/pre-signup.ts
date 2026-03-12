export const handler = async (event: any) => {
  const attrs = event.request?.userAttributes || {};

  if (!attrs.email) {
    throw new Error('Email is required');
  }
  if (!attrs.given_name || !attrs.family_name) {
    throw new Error('Given name and family name are required');
  }

  // Normalize email
  attrs.email = String(attrs.email).toLowerCase();

  const environment = process.env.ENVIRONMENT || 'development';
  if (environment !== 'production') {
    event.response.autoConfirmUser = true;
    event.response.autoVerifyEmail = true;
  }

  return event;
};
