import { describe, expect, it } from '@jest/globals';
import { detectSourceLanguage } from '../services/aiEvaluation/sourceLanguage.js';

const detect = content => detectSourceLanguage([{ content }]);

describe('detectSourceLanguage', () => {
  it('finds the dominant language of the documents', () => {
    expect(detect('The customer can track an order with the tracking link that is sent to your email. How to return an item and ask for a refund.')).toBe('English');
    expect(detect('Khách hàng có thể đổi trả sản phẩm trong vòng 30 ngày kể từ ngày nhận được đơn hàng của mình.')).toBe('Vietnamese');
    expect(detect('El cliente puede devolver los productos para obtener una devolución con el recibo del pedido por correo.')).toBe('Spanish');
  });

  it('stays English when the documents only mention other languages', () => {
    expect(detect('The chatbot is for the support team and can reply to you in other languages: 中文, Español, Français. This is the list of the features that are ready.')).toBe('English');
  });

  it('returns null when there is too little text', () => {
    expect(detect('OK')).toBeNull();
  });
});
