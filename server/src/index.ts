import { Body, Controller, Delete, Get, Module, Param, Post, Put, Query } from '@nestjs/common';
import { Auth, GraftUserId } from '@orchardlabs/graft-sdk/server';
import { VolumeBackupsService } from './backups.service';

@Controller()
class VolumeBackupsController {
  constructor(private readonly backups: VolumeBackupsService) {}

  @Get('overview')
  @Auth()
  overview(@Query('orgId') orgId: string, @GraftUserId() userId: string) {
    return this.backups.getOverview(orgId, userId);
  }

  @Post('overview/backup-all')
  @Auth()
  backupAll(@Body() body: { orgId: string }, @GraftUserId() userId: string) {
    return this.backups.triggerAllOrgBackups(body.orgId, userId);
  }

  @Get('deployments/:deploymentId')
  @Auth()
  deploymentBackups(@Param('deploymentId') deploymentId: string, @GraftUserId() userId: string) {
    return this.backups.getDeploymentBackups(deploymentId, userId);
  }

  @Post('deployments/:deploymentId/backup')
  @Auth()
  triggerBackup(
    @Param('deploymentId') deploymentId: string,
    @Body() body: { volumeName?: string },
    @GraftUserId() userId: string
  ) {
    return this.backups.triggerDeploymentBackup(deploymentId, userId, body?.volumeName);
  }

  @Put('deployments/:deploymentId/schedule')
  @Auth()
  saveSchedule(
    @Param('deploymentId') deploymentId: string,
    @Body() body: { enabled: boolean; intervalHours: number; keepLast: number },
    @GraftUserId() userId: string
  ) {
    return this.backups.saveSchedule(deploymentId, userId, body);
  }

  @Post('runs/:runId/restore')
  @Auth()
  restore(@Param('runId') runId: string, @GraftUserId() userId: string) {
    return this.backups.restoreBackup(runId, userId);
  }

  @Delete('runs/:runId')
  @Auth()
  remove(@Param('runId') runId: string, @GraftUserId() userId: string) {
    return this.backups.deleteBackup(runId, userId);
  }
}

@Module({
  controllers: [VolumeBackupsController],
  providers: [VolumeBackupsService]
})
export default class GraftModule {}
