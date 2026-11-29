import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import {
  SubscriptionPeriodEnum,
  SubscriptionStatusEnum,
  UserEntity,
} from '../../users/user.entity';
import { SubscriptionPlanEntity } from './subscription-plan.entity';

/** Table subscriptions: what plan a user bought and until when. */
@Entity('subscriptions')
@Index('idx_subscription_user_status', ['userId', 'status'])
@Index('idx_subscription_plan', ['planId'])
export class SubscriptionEntity {
  @PrimaryGeneratedColumn()
  id: number;

  @Column()
  userId: number;

  /** Тариф підписки: посилання на subscription_plans.id (рівень tier береться з плану). */
  @Column()
  planId: number;

  @Column({ type: 'enum', enum: SubscriptionPeriodEnum })
  period: SubscriptionPeriodEnum;

  @Column({ type: 'enum', enum: SubscriptionStatusEnum, default: SubscriptionStatusEnum.PENDING })
  status: SubscriptionStatusEnum;

  @Column({ type: 'timestamptz', nullable: true })
  startsAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  endsAt: Date | null;

  @Column({ type: 'varchar', nullable: true, unique: true })
  stripeSubscriptionId: string | null;

  // true when auto renewal is off
  @Column({ default: false })
  cancelAtPeriodEnd: boolean;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;

  @ManyToOne(() => UserEntity)
  user: UserEntity;

  /** Завантажується разом з підпискою, бо ліміти і рівень тарифу потрібні майже всюди. */
  @ManyToOne(() => SubscriptionPlanEntity, { eager: true, nullable: false })
  @JoinColumn({ foreignKeyConstraintName: 'FK_subscriptions_plan' })
  plan: SubscriptionPlanEntity;
}
