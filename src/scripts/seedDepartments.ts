import { closeDatabase, connectDatabase } from '../config/database.js';
import { Department, type DepartmentIconName } from '../modules/departments/department.model.js';

export const INITIAL_DEPARTMENTS: Array<{
  name: string;
  slug: string;
  description: string;
  iconName: DepartmentIconName;
  commonConditions: string[];
}> = [
  {
    name: 'Cardiology',
    slug: 'cardiology',
    description:
      'Preventive heart care, hypertension management, ECG interpretation, and chronic cardiovascular follow-ups.',
    iconName: 'heart',
    commonConditions: ['Hypertension', 'Chest discomfort', 'Arrhythmia'],
  },
  {
    name: 'Neurology',
    slug: 'neurology',
    description:
      'Evaluation and ongoing care for migraines, nerve pain, sleep-related neurological issues, and movement disorders.',
    iconName: 'brain',
    commonConditions: ['Migraine', 'Neuropathy', 'Vertigo'],
  },
  {
    name: 'Pediatrics',
    slug: 'pediatrics',
    description:
      'Child wellness checks, developmental guidance, seasonal illness consultations, and immunization counseling.',
    iconName: 'baby',
    commonConditions: ['Childhood fever', 'Growth tracking', 'Allergies'],
  },
  {
    name: 'Dermatology',
    slug: 'dermatology',
    description:
      'Clinical skin, hair, and nail consultations including eczema, acne management, and rash evaluations.',
    iconName: 'sparkles',
    commonConditions: ['Eczema', 'Acne', 'Skin rashes'],
  },
  {
    name: 'Orthopedics',
    slug: 'orthopedics',
    description:
      'Joint pain assessment, sports injury recovery plans, posture rehabilitation, and mobility consultations.',
    iconName: 'bone',
    commonConditions: ['Knee pain', 'Back strain', 'Sports injuries'],
  },
  {
    name: 'General Medicine',
    slug: 'general-medicine',
    description:
      'Primary care consultations, acute symptom triage, lab review, and chronic condition coordination.',
    iconName: 'stethoscope',
    commonConditions: ['Fever & flu', 'Diabetes care', 'Routine checkups'],
  },
];

export async function seedDepartments(): Promise<{ inserted: number; existing: number }> {
  let inserted = 0;
  let existing = 0;

  for (const dept of INITIAL_DEPARTMENTS) {
    const res = await Department.updateOne(
      { slug: dept.slug },
      { $setOnInsert: { ...dept, isActive: true } },
      { upsert: true },
    );
    if (res.upsertedCount > 0) {
      inserted += 1;
    } else {
      existing += 1;
    }
  }

  return { inserted, existing };
}

const isDirectRun =
  process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));

if (isDirectRun) {
  connectDatabase()
    .then(async () => {
      const result = await seedDepartments();
      console.log(
        `Department seed complete: ${result.inserted} inserted, ${result.existing} existing.`,
      );
      await closeDatabase();
      process.exit(0);
    })
    .catch(async (error) => {
      console.error('Department seed failed:', error instanceof Error ? error.message : error);
      await closeDatabase().catch(() => undefined);
      process.exit(1);
    });
}
