import type { Request, Response } from 'express';
import { sendSuccess } from '../../helpers/apiResponse.ts';
import LicenseService from './licenseService.ts';

export default class LicenseController {
  static status(_req: Request, res: Response) {
    return sendSuccess(res, LicenseService.status());
  }

  static activate(req: Request, res: Response) {
    return sendSuccess(res, LicenseService.activate(req.body));
  }

  static remove(_req: Request, res: Response) {
    return sendSuccess(res, LicenseService.remove());
  }
}
