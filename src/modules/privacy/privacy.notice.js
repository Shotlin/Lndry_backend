/**
 * The privacy notice shown in the apps (DPDP Act section 5, Rules rule 3).
 *
 * Change the wording only together with NOTICE_VERSION: people are asked again
 * when the version changes, and every consent records the version it was given to.
 */
export const NOTICE_VERSION = '2026-12-30'
export const AUDIENCES = ['CUSTOMER', 'PARTNER', 'CAPTAIN']
export const LANGS = ['en', 'hi', 'hi_Latn']
export const PURPOSES = ['SERVICE', 'MARKETING', 'LOCATION']
export const COMPLAINT_DAYS = 30

const CONTACT = { name: 'Anmol Kumar', role: 'Grievance Officer', email: 'privacy@lndry.in' }
const LINKS = {
  privacy: 'https://lndry.in/privacy',
  terms: 'https://lndry.in/terms',
  deletion: 'https://lndry.in/account-deletion',
}

// [data, purpose] per language, then which audiences see the row.
const ITEMS = [
  { for: AUDIENCES, en: ['Phone number', 'To sign you in with an OTP and to contact you about orders.'], hi: ['फ़ोन नंबर', 'OTP से साइन-इन करने और ऑर्डर के बारे में संपर्क करने के लिए।'], hi_Latn: ['Phone number', 'OTP se sign in karne aur order ke baare mein contact karne ke liye.'] },
  { for: AUDIENCES, en: ['Name and email', 'For your profile, bills and support.'], hi: ['नाम और ईमेल', 'आपकी प्रोफ़ाइल, बिल और सहायता के लिए।'], hi_Latn: ['Naam aur email', 'Aapki profile, bill aur support ke liye.'] },
  { for: ['CUSTOMER'], en: ['Address', 'To pick up and deliver your laundry.'], hi: ['पता', 'आपके कपड़े लेने और पहुँचाने के लिए।'], hi_Latn: ['Address', 'Aapke kapde pickup aur deliver karne ke liye.'] },
  { for: ['CUSTOMER'], en: ['Location', 'To show laundries near you and fill in your address.'], hi: ['लोकेशन', 'आपके पास की लॉन्ड्री दिखाने और पता भरने के लिए।'], hi_Latn: ['Location', 'Aapke paas ki laundry dikhane aur address bharne ke liye.'] },
  { for: ['CUSTOMER'], en: ['Order details and garment photos', 'To process your order and settle complaints.'], hi: ['ऑर्डर की जानकारी और कपड़ों की फ़ोटो', 'आपका ऑर्डर पूरा करने और शिकायत सुलझाने के लिए।'], hi_Latn: ['Order details aur kapdon ki photo', 'Aapka order poora karne aur complaint suljhane ke liye.'] },
  { for: ['CUSTOMER'], en: ['Payment references', 'To record payments and refunds. Card and UPI details stay with the payment company.'], hi: ['भुगतान के संदर्भ नंबर', 'भुगतान और रिफ़ंड का रिकॉर्ड रखने के लिए। कार्ड और UPI की जानकारी भुगतान कंपनी के पास रहती है।'], hi_Latn: ['Payment reference', 'Payment aur refund ka record rakhne ke liye. Card aur UPI details payment company ke paas rehti hain.'] },
  { for: ['CUSTOMER'], en: ['Voice search', "Your speech is turned into text by your phone's speech service. We do not record or keep the audio."], hi: ['आवाज़ से खोज', 'आपकी आवाज़ को आपके फ़ोन की स्पीच सेवा टेक्स्ट में बदलती है। हम ऑडियो रिकॉर्ड या सेव नहीं करते।'], hi_Latn: ['Voice search', 'Aapki awaaz ko aapke phone ki speech service text mein badalti hai. Hum audio record ya save nahi karte.'] },
  { for: ['PARTNER'], en: ['Business details and shop address', 'To list your laundry and send you orders.'], hi: ['व्यवसाय की जानकारी और दुकान का पता', 'आपकी लॉन्ड्री दिखाने और ऑर्डर भेजने के लिए।'], hi_Latn: ['Business details aur shop address', 'Aapki laundry list karne aur order bhejne ke liye.'] },
  { for: ['PARTNER'], en: ['KYC papers, PAN and GSTIN', 'To verify your business and meet tax law.'], hi: ['KYC दस्तावेज़, PAN और GSTIN', 'आपके व्यवसाय की जाँच और टैक्स कानून के पालन के लिए।'], hi_Latn: ['KYC documents, PAN aur GSTIN', 'Aapke business ki verification aur tax law ke liye.'] },
  { for: ['PARTNER'], en: ['Bank account', 'To pay you.'], hi: ['बैंक खाता', 'आपको भुगतान करने के लिए।'], hi_Latn: ['Bank account', 'Aapko payment karne ke liye.'] },
  { for: ['CAPTAIN'], en: ['Identity papers', 'To verify who you are and that you may drive.'], hi: ['पहचान के दस्तावेज़', 'आपकी पहचान और वाहन चलाने की अनुमति जाँचने के लिए।'], hi_Latn: ['ID documents', 'Aapki pehchaan aur driving permission verify karne ke liye.'] },
  { for: ['CAPTAIN'], en: ['Location while on duty', 'To give you nearby jobs and show the customer the delivery on the way.'], hi: ['ड्यूटी के समय लोकेशन', 'पास के काम देने और ग्राहक को रास्ते में डिलीवरी दिखाने के लिए।'], hi_Latn: ['Duty ke time location', 'Paas ke jobs dene aur customer ko raaste mein delivery dikhane ke liye.'] },
  { for: ['CAPTAIN'], en: ['Jobs and earnings', 'To calculate and pay what you earned.'], hi: ['काम और कमाई', 'आपकी कमाई का हिसाब और भुगतान करने के लिए।'], hi_Latn: ['Jobs aur earnings', 'Aapki kamai ka hisaab aur payment karne ke liye.'] },
  { for: AUDIENCES, en: ['Device and notification token', 'To send notifications and keep your account secure.'], hi: ['डिवाइस और नोटिफ़िकेशन टोकन', 'नोटिफ़िकेशन भेजने और आपका खाता सुरक्षित रखने के लिए।'], hi_Latn: ['Device aur notification token', 'Notification bhejne aur account secure rakhne ke liye.'] },
]

const PURPOSE_TEXT = {
  SERVICE: {
    required: true,
    en: ['Running the service', 'Your account, orders, payments and support. The service cannot work without this.'],
    hi: ['सेवा चलाना', 'आपका खाता, ऑर्डर, भुगतान और सहायता। इसके बिना सेवा नहीं चल सकती।'],
    hi_Latn: ['Service chalana', 'Aapka account, order, payment aur support. Iske bina service nahi chal sakti.'],
  },
  MARKETING: {
    required: false,
    en: ['Offers and news', 'Promotional notifications. You can turn this off at any time; order updates still arrive.'],
    hi: ['ऑफ़र और समाचार', 'प्रचार वाले नोटिफ़िकेशन। आप इसे कभी भी बंद कर सकते हैं; ऑर्डर की जानकारी आती रहेगी।'],
    hi_Latn: ['Offers aur news', 'Promotional notification. Aap ise kabhi bhi band kar sakte hain; order updates aate rahenge.'],
  },
  LOCATION: {
    required: false,
    en: ['Location', 'Using your location to find places near you.'],
    hi: ['लोकेशन', 'आपके पास की जगहें खोजने के लिए लोकेशन का उपयोग।'],
    hi_Latn: ['Location', 'Aapke paas ki jagah dhoondhne ke liye location ka use.'],
  },
}

const TITLE = { en: 'Your data and your rights', hi: 'आपका डेटा और आपके अधिकार', hi_Latn: 'Aapka data aur aapke rights' }

const INTRO = {
  en: `LNDRY CARE TECHNOLOGIES PRIVATE LIMITED uses the data below, only for the reasons shown. You can see, correct or delete your data and withdraw consent in the app. Complaints are answered within ${COMPLAINT_DAYS} days; you may also complain to the Data Protection Board of India. You must be 18 or older.`,
  hi: `LNDRY CARE TECHNOLOGIES PRIVATE LIMITED नीचे दिया गया डेटा केवल बताए गए कामों के लिए इस्तेमाल करती है। आप ऐप में अपना डेटा देख, सुधार या हटा सकते हैं और सहमति वापस ले सकते हैं। शिकायत का जवाब ${COMPLAINT_DAYS} दिन में दिया जाता है; आप भारतीय डेटा संरक्षण बोर्ड में भी शिकायत कर सकते हैं। आपकी उम्र 18 साल या ज़्यादा होनी चाहिए।`,
  hi_Latn: `LNDRY CARE TECHNOLOGIES PRIVATE LIMITED neeche diya data sirf bataye gaye kaam ke liye use karti hai. Aap app mein apna data dekh, sudhaar ya delete kar sakte hain aur consent wapas le sakte hain. Complaint ka jawab ${COMPLAINT_DAYS} din mein diya jaata hai; aap Data Protection Board of India mein bhi complaint kar sakte hain. Aapki umar 18 saal ya usse zyada honi chahiye.`,
}

export function privacyNotice(audience = 'CUSTOMER', lang = 'en') {
  return {
    version: NOTICE_VERSION,
    audience,
    lang,
    title: TITLE[lang],
    intro: INTRO[lang],
    items: ITEMS.filter((i) => i.for.includes(audience)).map((i) => ({ data: i[lang][0], purpose: i[lang][1] })),
    purposes: PURPOSES.map((key) => {
      const p = PURPOSE_TEXT[key]
      return { key, title: p[lang][0], description: p[lang][1], required: p.required }
    }),
    contact: CONTACT,
    complaint_days: COMPLAINT_DAYS,
    links: LINKS,
  }
}
