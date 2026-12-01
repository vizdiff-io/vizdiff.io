import type { MigrationInterface, QueryRunner } from "typeorm"

export class AddGitLabStatusCommitSha1758000000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE screenshot_tests ADD COLUMN gitlab_status_commit_sha text`)
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE screenshot_tests DROP COLUMN gitlab_status_commit_sha`)
  }
}
