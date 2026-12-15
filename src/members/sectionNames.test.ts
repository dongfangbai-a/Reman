import assert from 'node:assert/strict';
import { posix, win32 } from 'node:path';
import { test } from 'node:test';
import { isSectionPath, sameSectionName, sectionPathName } from './sectionNames.ts';

test('分组名里的路径：Windows 上只认盘符路径，其他系统只认 / 开头的，系统还没取到时两种都认', () => {
	assert.equal(isSectionPath('E:\\work\\reman', 'win32'), true);
	assert.equal(isSectionPath('E:/work/reman', 'win32'), true);
	assert.equal(isSectionPath('E:\\', 'win32'), true);
	// 其他系统上盘符路径不是路径：E:/a 只是一个名字。
	assert.equal(isSectionPath('E:/a', 'linux'), false);
	assert.equal(isSectionPath('E:\\a', 'darwin'), false);
	assert.equal(isSectionPath('/home/me/reman', 'linux'), true);
	assert.equal(isSectionPath('/home/me/reman', 'darwin'), true);
	// Windows 上 /v1/state、/project 这类不是路径。
	assert.equal(isSectionPath('/home/me/reman', 'win32'), false);
	// 网页端刚打开、运行时所在的系统还没取到时：两种都先认。
	assert.equal(isSectionPath('/home/me/reman', undefined), true);
	assert.equal(isSectionPath('E:\\work\\reman', undefined), true);
	// 只有一个冒号、没有分隔符的不是盘符路径；没有分隔符的相对路径、网络路径都不是。
	assert.equal(isSectionPath('E:', 'win32'), false);
	assert.equal(isSectionPath('项目A', 'win32'), false);
	assert.equal(isSectionPath('docs/a.md', 'linux'), false);
	assert.equal(isSectionPath('http://example.com', 'linux'), false);
	assert.equal(isSectionPath('\\\\server\\share', 'win32'), false);
});

test('路径写成分组名：折叠连续的分隔符，去掉 . 段，.. 段退到上一级，根目录留着', () => {
	assert.equal(sectionPathName('  E:\\work\\reman  ', 'win32'), 'E:\\work\\reman');
	assert.equal(sectionPathName('E:\\work\\reman\\', 'win32'), 'E:\\work\\reman');
	assert.equal(sectionPathName('E:\\work\\reman\\\\', 'win32'), 'E:\\work\\reman');
	assert.equal(sectionPathName('E:/work/reman', 'win32'), 'E:\\work\\reman');
	assert.equal(sectionPathName('E:/work/reman/', 'win32'), 'E:\\work\\reman');
	assert.equal(sectionPathName('E:\\work\\\\reman', 'win32'), 'E:\\work\\reman');
	assert.equal(sectionPathName('E:\\work\\.\\reman', 'win32'), 'E:\\work\\reman');
	assert.equal(sectionPathName('E:\\work\\other\\..\\reman', 'win32'), 'E:\\work\\reman');
	assert.equal(sectionPathName('E:\\..\\reman', 'win32'), 'E:\\reman');
	assert.equal(sectionPathName('E:\\', 'win32'), 'E:\\');
	assert.equal(sectionPathName('E:/', 'win32'), 'E:\\');
	assert.equal(sectionPathName('E:\\.', 'win32'), 'E:\\');
	assert.equal(sectionPathName('E:\\..', 'win32'), 'E:\\');
	assert.equal(sectionPathName('/home/me/reman/', 'linux'), '/home/me/reman');
	assert.equal(sectionPathName('/home//me/./reman', 'linux'), '/home/me/reman');
	assert.equal(sectionPathName('/home/me/../reman', 'linux'), '/home/reman');
	assert.equal(sectionPathName('/../home', 'linux'), '/home');
	assert.equal(sectionPathName('/', 'linux'), '/');
	// 不是绝对路径的名字原样返回（空串也是）；其他系统上的盘符名字不是路径，也原样返回。
	assert.equal(sectionPathName('项目A', 'win32'), '项目A');
	assert.equal(sectionPathName('a/./b', 'linux'), 'a/./b');
	assert.equal(sectionPathName('', 'win32'), '');
	assert.equal(sectionPathName('E:/a', 'linux'), 'E:/a');
	assert.equal(sectionPathName('/home/me', 'win32'), '/home/me');
});

test('其他系统上反斜杠是普通的文件名字符，不是分隔符', () => {
	// 目录名里带反斜杠：原样保留，不和 /home/me/a/b 混成同一个分组。
	assert.equal(sectionPathName('/home/me/a\\b', 'linux'), '/home/me/a\\b');
	assert.equal(sectionPathName('/a\\b', 'linux'), '/a\\b');
	assert.equal(sectionPathName('/a\\..\\b', 'linux'), '/a\\..\\b');
	// `a\b` 是一个目录名，`..` 退回上一级（根目录）。
	assert.equal(sectionPathName('/a\\b/../c', 'linux'), '/c');
	assert.equal(sectionPathName('/a\\b/./c', 'linux'), '/a\\b/c');
	assert.equal(sectionPathName('/a\\b\\', 'linux'), '/a\\b\\');
	assert.equal(sectionPathName('/a\\b/', 'linux'), '/a\\b');
	assert.equal(sameSectionName('/a\\b', '/a/b', 'linux'), false);
	assert.equal(sameSectionName('/a\\b', '/a\\b/', 'linux'), true);
	assert.equal(sameSectionName('/a\\..\\b', '/b', 'linux'), false);
	// 盘符路径仍然两种分隔符都认。
	assert.equal(sectionPathName('E:\\a/b', 'win32'), 'E:\\a\\b');
});

test('路径写成分组名的结果和 node:path 的 normalize 一样', () => {
	// normalize 之后去掉末尾的分隔符；根目录（E:\、/）的分隔符留着。
	const windows = (value: string) => {
		const normalized = win32.normalize(value);
		return /^[A-Za-z]:\\$/.test(normalized) ? normalized : normalized.replace(/[\\/]+$/, '');
	};
	const unix = (value: string) => {
		const normalized = posix.normalize(value);
		return normalized === '/' ? normalized : normalized.replace(/\/+$/, '');
	};
	const cases = [
		'E:\\', 'E:/', 'E:\\a', 'E:\\a\\', 'E:/a/b/', 'E:\\a\\\\b', 'E:\\a\\.\\b', 'E:\\a\\..\\b', 'E:\\..\\a', 'E:\\a\\..\\..', 'E:\\a\\b\\..\\..\\c',
		'E:\\项目\\子目录', 'E:\\a b\\c', 'E:\\\\a', 'E:/a//b/./c/../d',
	];
	for (const value of cases) assert.equal(sectionPathName(value, 'win32'), windows(value), value);
	const posixCases = [
		'/', '/a', '/a/', '/a//b', '/a/./b', '/a/../b', '/../a', '/a/b/../../c', '/项目/子目录', '/a b/c', '//a//b/./c/../d',
		'/a\\b', '/a\\..\\b', '/a\\b/../c', '/a\\b/./c', '/home/me/a\\b', '/a\\b\\',
	];
	for (const value of posixCases) assert.equal(sectionPathName(value, 'linux'), unix(value), value);
});

test('同一个分组名：路径的写法不同也算同一个，只折英文字母的大小写', () => {
	assert.equal(sameSectionName('E:\\work\\reman', 'E:\\work\\reman\\', 'win32'), true);
	assert.equal(sameSectionName('E:\\work\\reman', 'E:/work/reman', 'win32'), true);
	assert.equal(sameSectionName('E:\\work\\reman', 'E:\\work\\\\.\\reman', 'win32'), true);
	assert.equal(sameSectionName('E:\\work\\reman', 'E:\\work\\other\\..\\reman', 'win32'), true);
	assert.equal(sameSectionName('E:\\Work\\REMAN', 'e:\\work\\reman', 'win32'), true);
	assert.equal(sameSectionName(' 项目A ', '项目A', 'win32'), true);
	assert.equal(sameSectionName('project', 'PROJECT', 'win32'), true);
	assert.equal(sameSectionName('/home//me', '/home/me', 'linux'), true);
	assert.equal(sameSectionName('E:\\work\\reman', 'E:\\work\\reman2', 'win32'), false);
	assert.equal(sameSectionName('E:\\work\\reman', 'D:\\work\\reman', 'win32'), false);
	assert.equal(sameSectionName('E:\\a\\b', 'E:\\a\\..\\b', 'win32'), false);
	// Windows 上 /a 和 /a/ 不是同一个：/a 不是路径，不做归一。
	assert.equal(sameSectionName('/a', '/a/', 'win32'), false);
	assert.equal(sameSectionName('/a', '/a/', 'linux'), true);
	// 其他系统上盘符路径不是路径：E:/a 和 E:\a 是两个名字。
	assert.equal(sameSectionName('E:/a', 'E:\\a', 'linux'), false);
	// 数据库不分大小写之外的字符：这两个名字在数据库里不同，这里也必须不同。
	assert.equal(sameSectionName('项目', '項目', 'win32'), false);
	assert.equal(sameSectionName('a b', 'a　b', 'win32'), false);
});
