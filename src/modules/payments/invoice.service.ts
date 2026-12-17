import PDFDocument from 'pdfkit';

export interface InvoicePdfData {
  invoiceNumber: string;
  invoiceGeneratedAt: Date;
  appointmentId: string;
  patientName: string;
  patientEmail: string;
  doctorName: string;
  doctorSpecialty: string;
  doctorRegistrationNumber: string;
  clinicName: string;
  clinicLocation: string;
  slotStart: Date;
  slotEnd: Date;
  consultationType: string;
  amount: number;
  currency: string;
  paymentReference: string;
  paidAt: Date;
}

function formatCurrency(amount: number, currency: string): string {
  return `${amount.toFixed(2)} ${currency.toUpperCase()}`;
}

export async function generateConsultationInvoicePdf(data: InvoicePdfData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50, compress: false });
    const chunks: Buffer[] = [];

    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', (err: Error) => reject(err));

    // Header
    doc
      .fontSize(20)
      .fillColor('#0d9488')
      .text('MediBridge Healthcare', { align: 'left' })
      .fontSize(11)
      .fillColor('#475569')
      .text('Official Consultation Payment Invoice')
      .moveDown(0.5);

    doc
      .fontSize(10)
      .fillColor('#0f172a')
      .text(`Invoice Number: ${data.invoiceNumber}`)
      .text(`Generated Date: ${data.invoiceGeneratedAt.toISOString()}`)
      .text('Payment Status: PAID')
      .moveDown(1);

    // Patient & Doctor Columns
    doc
      .fontSize(12)
      .fillColor('#0d9488')
      .text('Patient Information')
      .fontSize(10)
      .fillColor('#0f172a')
      .text(`Name: ${data.patientName}`)
      .text(`Email: ${data.patientEmail}`)
      .moveDown(0.8);

    doc
      .fontSize(12)
      .fillColor('#0d9488')
      .text('Specialist Information')
      .fontSize(10)
      .fillColor('#0f172a')
      .text(`Doctor: ${data.doctorName}`)
      .text(`Specialization: ${data.doctorSpecialty}`)
      .text(`Registration Number: ${data.doctorRegistrationNumber}`)
      .text(`Clinic: ${data.clinicName}${data.clinicLocation ? `, ${data.clinicLocation}` : ''}`)
      .moveDown(0.8);

    // Appointment Details
    doc
      .fontSize(12)
      .fillColor('#0d9488')
      .text('Appointment Details')
      .fontSize(10)
      .fillColor('#0f172a')
      .text(`Appointment ID: ${data.appointmentId}`)
      .text(
        `Schedule (UTC): ${data.slotStart.toISOString().slice(0, 16).replace('T', ' ')} - ${data.slotEnd.toISOString().slice(11, 16)} UTC`,
      )
      .text(`Consultation Type: ${data.consultationType}`)
      .moveDown(0.8);

    // Fee Breakdown
    doc
      .fontSize(12)
      .fillColor('#0d9488')
      .text('Fee Breakdown')
      .fontSize(10)
      .fillColor('#0f172a')
      .text(`Consultation Fee: ${formatCurrency(data.amount, data.currency)}`)
      .text(`Additional Charges: ${formatCurrency(0, data.currency)}`)
      .text(`Discount: ${formatCurrency(0, data.currency)}`)
      .fontSize(11)
      .text(`Total Paid: ${formatCurrency(data.amount, data.currency)}`)
      .moveDown(0.8);

    // Payment Confirmation
    doc
      .fontSize(12)
      .fillColor('#0d9488')
      .text('Payment Confirmation')
      .fontSize(10)
      .fillColor('#0f172a')
      .text('Status: PAID')
      .text(`Payment Reference: ${data.paymentReference}`)
      .text(`Paid At (UTC): ${data.paidAt.toISOString()}`)
      .moveDown(1.5);

    doc
      .fontSize(9)
      .fillColor('#64748b')
      .text(
        'This is a system-generated consultation invoice from MediBridge. Retain this document for your medical and billing records.',
      );

    doc.end();
  });
}
