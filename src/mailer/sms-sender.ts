/**
 * Sends an OTP verification code via SMS.
 * @param {string} mobileNumber - The user's phone number with country code.
 * @param {string} otpCode - The 6-digit OTP code.
 */
export const sendOTPtoMobile = async (
  mobileNumber: string,
  otpCode: string,
) => {
  try {
    // TODO: Replace this block with your actual SMS provider SDK
    // Example (Twilio):
    // const twilioClient = require('twilio')(process.env.TWILIO_SID, process.env.TWILIO_AUTH_TOKEN);
    // await twilioClient.messages.create({
    //   body: `Your Eventomir verification code is: ${otpCode}`,
    //   from: process.env.TWILIO_PHONE_NUMBER,
    //   to: mobileNumber
    // });

    // Mock implementation for development
    console.log(`Sending OTP [${otpCode}] to mobile ${mobileNumber}`);

    return true;
  } catch (error: any) {
    console.error(" Error sending SMS:", error);
    throw new Error("Failed to send SMS OTP");
  }
};
